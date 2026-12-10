import { z } from 'zod';
import { lazadaPushSignature } from '../src/channels/lazada/lazada.gateway';
import { MarketplacePoller } from '../src/channels/marketplace-poller';
import { must } from '../src/common/assert';
import { JOBS } from '../src/jobs/jobs.service';
import {
  at,
  bodyOf,
  createTestApp,
  env,
  erroredJobs,
  fulfilEverything,
  idOf,
  issueAll,
  only,
  onlyUnit,
  placeWebsiteOrder,
  resetOrders,
  TestApp,
  unitsOf,
} from './test-app';

const Profit = z.object({
  revenue: z.object({ source: z.string(), settled: z.boolean(), amountMyr: z.string() }),
  buyerRefundsMyr: z.string(),
  esimCost: z.object({ myr: z.string() }),
  providerCredits: z.object({ myr: z.string(), pendingClaims: z.number() }),
  profitMyr: z.string(),
});

const BuyerView = z.object({
  items: z.array(z.object({ esims: z.array(z.object({ status: z.string(), qrCode: z.string().nullable(), iccid: z.string().nullable() })) })),
});

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(() => t.close());
beforeEach(async () => {
  await resetOrders(t.prisma);
  t.provider.orders.clear();
  t.provider.createCalls.length = 0;
  t.delivery.sent.length = 0;
  t.shopee.orders.clear();
  t.shopee.refunds.clear();
  t.shopee.settlements.clear();
  t.lazada.orders.clear();
  t.lazada.refunds.clear();
});

const profitOf = async (orderId: string) => Profit.parse(bodyOf(await t.http().get(`/admin/orders/${orderId}/profit`)));

const requestRefund = (orderId: string, requestId: string, unitIds: string[]) =>
  t.http().post(`/website/orders/${orderId}/refund-requests`).send({ requestId, unitIds });

const approve = (refundId: string, lines: { unitId: string; buyerRefundMyr: string }[] = []) =>
  t.http().post(`/admin/refunds/${refundId}/approve`).send({ lines });

const recordCredit = (lineId: string, amountUsd: string) =>
  t.http().post(`/admin/refund-lines/${lineId}/provider-credit`).send({ amountUsd });

async function markUsed(unit: { providerOrderNo: string | null }): Promise<void> {
  await t.http().post('/webhooks/provider').send(t.provider.statusChanged(must(unit.providerOrderNo, 'providerOrderNo'), 'INUSE'));
}

async function ingestMarketplaceOrder(channel: 'SHOPEE' | 'LAZADA', id: string, lines: { lineId: string; sku: string; qty: number; price: string }[]) {
  const gateway = channel === 'SHOPEE' ? t.shopee : t.lazada;
  gateway.orders.set(id, {
    channel,
    externalOrderId: id,
    channelStatus: channel === 'SHOPEE' ? 'READY_TO_SHIP' : 'pending',
    fulfillable: true,
    cancelled: false,
    placedAt: new Date('2026-12-01T04:00:00Z'),
    items: lines.map((l) => ({ externalLineId: l.lineId, sellerSku: l.sku, quantity: l.qty, unitPriceMyr: l.price })),
  });
  await t.jobs.enqueue(t.prisma, JOBS.channelFetchOrder, { channel, externalOrderId: id });
  await fulfilEverything(t);
  return t.prisma.order.findUniqueOrThrow({ where: { channel_externalOrderId: { channel, externalOrderId: id } } });
}

async function cancelOnPlatform(channel: 'SHOPEE' | 'LAZADA', id: string): Promise<void> {
  const gateway = channel === 'SHOPEE' ? t.shopee : t.lazada;
  const current = await gateway.fetchOrder(id);
  gateway.orders.set(id, { ...current, channelStatus: channel === 'SHOPEE' ? 'CANCELLED' : 'canceled', cancelled: true, fulfillable: false });
  await t.jobs.enqueue(t.prisma, JOBS.channelFetchOrder, { channel, externalOrderId: id });
}

describe('case 1: refund before activation (website)', () => {
  it('refunds the buyer in full, hides the eSIM, and records the provider credit separately', async () => {
    await placeWebsiteOrder(t, 'W-R1', [{ sku: 'TH-PLAN-5GB-7D', quantity: 1 }], '22.56', '0.68');
    await fulfilEverything(t);
    const unit = await onlyUnit(t, 'WEBSITE', 'W-R1');

    const request = await t.http().post('/website/orders/W-R1/refund-requests').send({ requestId: 'rr-1', unitIds: [unit.id], reason: 'Trip cancelled' });
    expect(bodyOf(request)).toMatchObject({ status: 'REQUESTED' });
    expect(idOf(await requestRefund('W-R1', 'rr-1', [unit.id]))).toBe(idOf(request));

    expect(bodyOf(await approve(idOf(request)))).toMatchObject({ status: 'APPROVED', buyerRefundMyr: '22.56' });
    expect((await approve(idOf(request))).status).toBe(200);

    const refunded = await onlyUnit(t, 'WEBSITE', 'W-R1');
    expect(refunded.status).toBe('REFUNDED');
    const line = only(refunded.refundLines);
    expect(line).toMatchObject({ usageAtRefund: 'UNUSED', providerCreditStatus: 'PENDING' });
    const view = BuyerView.parse(bodyOf(await t.http().get('/website/orders/W-R1')));
    expect(view.items.flatMap((i) => i.esims)).toEqual([{ status: 'REFUNDED', qrCode: null, iccid: null }]);

    // The provider credits the full cost (3.76 USD) after the manual request.
    const credit = await t.http().post(`/admin/refund-lines/${line.id}/provider-credit`).send({ amountUsd: '3.76', note: 'ticket #123' });
    expect(bodyOf(credit)).toMatchObject({ providerCreditStatus: 'RECORDED', providerCreditUsd: '3.76' });

    const order = await t.prisma.order.findFirstOrThrow({ where: { externalOrderId: 'W-R1' } });
    const profit = await profitOf(order.id);
    expect(profit.revenue).toMatchObject({ source: 'WEBSITE_PAYMENT', amountMyr: '-0.68' }); // 22.56 − 0.68 fee − 22.56 refund
    expect(profit.esimCost.myr).toBe('15.04');
    expect(profit.providerCredits.myr).toBe('15.04');
    expect(profit.profitMyr).toBe('-0.68'); // we only lose the gateway fee
  });

  it('the same refund request posted concurrently creates one refund', async () => {
    await placeWebsiteOrder(t, 'W-R1C', [{ sku: 'TH-PLAN-5GB-7D', quantity: 1 }], '22.56');
    await fulfilEverything(t);
    const unit = await onlyUnit(t, 'WEBSITE', 'W-R1C');
    const [a, b] = await Promise.all([requestRefund('W-R1C', 'same', [unit.id]), requestRefund('W-R1C', 'same', [unit.id])]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(idOf(a)).toBe(idOf(b));
    expect(await t.prisma.refund.count()).toBe(1);
  });
});

describe('case 2: refund after a few days of use (Shopee)', () => {
  it('takes the buyer amount from Shopee, records a partial provider credit, profit follows escrow once settled', async () => {
    const order = await ingestMarketplaceOrder('SHOPEE', 'SHP-R2', [{ lineId: '1:1', sku: 'VN-DAY-1GB-7D', qty: 1, price: '32.40' }]);
    await markUsed(await onlyUnit(t, 'SHOPEE', 'SHP-R2'));

    t.shopee.putRefund({
      channel: 'SHOPEE',
      externalOrderId: 'SHP-R2',
      externalRefundId: 'RET-2',
      status: 'APPROVED',
      buyerRefundMyr: '18.00',
      items: [{ externalLineId: '1:1', quantity: 1 }],
      reason: 'Slow network',
    });
    await t.app.get(MarketplacePoller).pollRefunds();
    await t.app.get(MarketplacePoller).pollRefunds();
    await t.jobs.drain();

    const refunded = await onlyUnit(t, 'SHOPEE', 'SHP-R2');
    expect(refunded.status).toBe('REFUNDED');
    const line = only(refunded.refundLines);
    expect(line).toMatchObject({ usageAtRefund: 'USED', providerCreditStatus: 'PENDING' });
    expect(line.buyerRefundMyr.toFixed(2)).toBe('18.00');

    await recordCredit(line.id, '1.50');
    const estimated = await profitOf(order.id);
    expect(estimated.revenue).toMatchObject({ source: 'ESTIMATE', settled: false, amountMyr: '12.24' }); // (32.40 − 18.00) × 0.85
    expect(estimated.profitMyr).toBe('-3.36'); // 12.24 − 21.60 cost + 6.00 credit

    t.shopee.settlements.set('SHP-R2', [
      { source: 'SHOPEE_ESCROW', externalId: 'SHP-R2:escrow_amount', type: 'ESCROW_AMOUNT', amountMyr: '11.20', occurredAt: new Date() },
    ]);
    await t.http().post(`/admin/orders/${order.id}/sync-settlement`).send();
    const settled = await profitOf(order.id);
    expect(settled.revenue).toMatchObject({ source: 'SHOPEE_ESCROW', settled: true, amountMyr: '11.20' });
    expect(settled.profitMyr).toBe('-4.40');
  });

  it('website: a used eSIM needs an explicit buyer amount', async () => {
    await placeWebsiteOrder(t, 'W-R2', [{ sku: 'TH-DAY-1GB-5D', quantity: 1 }], '17.64');
    await fulfilEverything(t);
    const unit = await onlyUnit(t, 'WEBSITE', 'W-R2');
    await markUsed(unit);
    const refundId = idOf(await requestRefund('W-R2', 'rr-2', [unit.id]));

    expect((await approve(refundId)).status).toBe(400);
    const ok = await approve(refundId, [{ unitId: unit.id, buyerRefundMyr: '7.00' }]);
    expect(bodyOf(ok)).toMatchObject({ status: 'APPROVED', buyerRefundMyr: '7.00' });
  });

  it('an approval racing a rejection waits for it and is refused', async () => {
    await placeWebsiteOrder(t, 'W-RACE', [{ sku: 'TH-DAY-1GB-5D', quantity: 1 }], '17.64');
    await fulfilEverything(t);
    const unit = await onlyUnit(t, 'WEBSITE', 'W-RACE');
    const refundId = idOf(await requestRefund('W-RACE', 'race', [unit.id]));

    let approval: Promise<{ status: number }> | undefined;
    await t.prisma.$transaction(async (tx) => {
      await tx.refund.update({ where: { id: refundId }, data: { status: 'REJECTED', decidedAt: new Date() } });
      // The approval reads REQUESTED (not yet committed) and then blocks on the refund row lock.
      approval = approve(refundId).then((res) => res);
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    expect((await must(approval, 'approval')).status).toBe(409);
    expect((await onlyUnit(t, 'WEBSITE', 'W-RACE')).status).toBe('DELIVERED');
  });

  it('a rejected refund cannot be approved afterwards', async () => {
    await placeWebsiteOrder(t, 'W-R2R', [{ sku: 'TH-DAY-1GB-5D', quantity: 1 }], '17.64');
    await fulfilEverything(t);
    const unit = await onlyUnit(t, 'WEBSITE', 'W-R2R');
    const refundId = idOf(await requestRefund('W-R2R', 'rr-r', [unit.id]));
    expect((await t.http().post(`/admin/refunds/${refundId}/reject`)).status).toBe(200);
    expect((await approve(refundId)).status).toBe(409);
    expect((await onlyUnit(t, 'WEBSITE', 'W-R2R')).status).toBe('DELIVERED');
  });
});

describe('case 3: partial refund (Lazada, 1 of 3 eSIMs)', () => {
  it('refunds one unit; the other two stay delivered and visible', async () => {
    const order = await ingestMarketplaceOrder(
      'LAZADA',
      'LZ-R3',
      ['31', '32', '33'].map((lineId) => ({ lineId, sku: 'SG-PLAN-10GB-15D', qty: 1, price: '40.80' })),
    );
    t.lazada.refunds.set('REV-3', {
      channel: 'LAZADA',
      externalOrderId: 'LZ-R3',
      externalRefundId: 'REV-3',
      status: 'APPROVED',
      buyerRefundMyr: '40.80',
      items: [{ externalLineId: '32', quantity: 1 }],
    });
    const body = JSON.stringify({
      seller_id: '1',
      message_type: 10,
      timestamp: 1,
      data: { trade_order_id: 'LZ-R3', reverse_order_id: 'REV-3', reverse_status: 'REFUND_SUCCESS', status_update_time: 1 },
    });
    const auth = lazadaPushSignature(env('LAZADA_APP_KEY'), body, env('LAZADA_APP_SECRET'));
    for (let i = 0; i < 2; i++) {
      await t.http().post('/webhooks/lazada').set('Content-Type', 'application/json').set('Authorization', auth).send(body);
    }
    await t.jobs.drain();

    const units = await unitsOf(t, 'LAZADA', 'LZ-R3');
    expect(units.map((u) => [u.orderItem.externalLineId, u.status])).toEqual([
      ['31', 'DELIVERED'],
      ['32', 'REFUNDED'],
      ['33', 'DELIVERED'],
    ]);
    const refund = only(await t.prisma.refund.findMany({ where: { orderId: order.id }, include: { lines: true } }));
    expect(refund.lines).toHaveLength(1);

    const profit = await profitOf(order.id);
    expect(profit.buyerRefundsMyr).toBe('40.80');
    expect(profit.providerCredits.pendingClaims).toBe(1);
  });

  it('a second refund of an already refunded unit is refused', async () => {
    await placeWebsiteOrder(t, 'W-R3', [{ sku: 'TH-DAY-1GB-5D', quantity: 2 }], '35.28');
    await fulfilEverything(t);
    const unit = at(await unitsOf(t, 'WEBSITE', 'W-R3'), 0);
    const first = idOf(await requestRefund('W-R3', 'a', [unit.id]));
    const second = idOf(await requestRefund('W-R3', 'b', [unit.id]));
    await approve(first);
    expect((await approve(second)).status).toBe(409);
    expect((await requestRefund('W-R3', 'c', [unit.id])).status).toBe(409);
  });
});

describe('refunds racing fulfilment', () => {
  it('refunded before the purchase was sent: nothing is bought, no provider credit to claim', async () => {
    await placeWebsiteOrder(t, 'W-R4', [{ sku: 'TH-DAY-1GB-5D', quantity: 1 }], '17.64');
    const unit = await onlyUnit(t, 'WEBSITE', 'W-R4');
    await approve(idOf(await requestRefund('W-R4', 'x', [unit.id])));
    await t.jobs.drain();

    expect(t.provider.createCalls).toHaveLength(0);
    const after = await onlyUnit(t, 'WEBSITE', 'W-R4');
    expect(only(after.purchases)).toMatchObject({ status: 'FAILED', errorCode: 'NOT_NEEDED' });
    expect(only(after.refundLines)).toMatchObject({ usageAtRefund: 'NOT_ISSUED', providerCreditStatus: 'NOT_APPLICABLE' });
  });

  it('a rejected refund stays not-applicable when a later approved refund is issued late', async () => {
    await placeWebsiteOrder(t, 'W-R9', [{ sku: 'TH-DAY-1GB-5D', quantity: 1 }], '17.64');
    await t.jobs.drain();
    const unit = await onlyUnit(t, 'WEBSITE', 'W-R9');
    const rejectedId = idOf(await requestRefund('W-R9', 'rej', [unit.id]));
    expect((await t.http().post(`/admin/refunds/${rejectedId}/reject`)).status).toBe(200);
    expect((await approve(idOf(await requestRefund('W-R9', 'ok', [unit.id])))).status).toBe(200);
    await issueAll(t);
    await t.jobs.drain();

    const lines = await t.prisma.refundLine.findMany({
      where: { unitId: unit.id },
      include: { refund: true },
      orderBy: { refund: { externalRefundId: 'asc' } },
    });
    expect(lines.map((l) => [l.refund.externalRefundId, l.refund.status, l.providerCreditStatus])).toEqual([
      ['ok', 'APPROVED', 'PENDING'],
      ['rej', 'REJECTED', 'NOT_APPLICABLE'],
    ]);
    expect(t.delivery.sent).toHaveLength(0);
  });

  it('refunded while the purchase was in flight: the eSIM is kept on record, never delivered, and becomes a claim', async () => {
    await placeWebsiteOrder(t, 'W-R5', [{ sku: 'TH-DAY-1GB-5D', quantity: 1 }], '17.64');
    await t.jobs.drain();
    const unit = await onlyUnit(t, 'WEBSITE', 'W-R5');
    await approve(idOf(await requestRefund('W-R5', 'y', [unit.id])));
    await issueAll(t);
    await t.jobs.drain();

    expect(t.delivery.sent).toHaveLength(0);
    const after = await onlyUnit(t, 'WEBSITE', 'W-R5');
    expect(after.status).toBe('REFUNDED');
    expect(after.iccid).not.toBeNull();
    expect(only(after.refundLines)).toMatchObject({ usageAtRefund: 'UNUSED', providerCreditStatus: 'PENDING' });
  });

  it('a Shopee cancellation refunds every unit in full', async () => {
    await ingestMarketplaceOrder('SHOPEE', 'SHP-R6', [{ lineId: '1:1', sku: 'CN-PLAN-1GB-3D', qty: 2, price: '7.32' }]);
    await cancelOnPlatform('SHOPEE', 'SHP-R6');
    await t.jobs.drain();

    expect((await unitsOf(t, 'SHOPEE', 'SHP-R6')).map((u) => u.status)).toEqual(['REFUNDED', 'REFUNDED']);
    const refund = await t.prisma.refund.findFirstOrThrow({ where: { externalRefundId: 'cancel' } });
    expect(refund.buyerRefundMyr.toFixed(2)).toBe('14.64');
  });

  it('a cancellation still goes through when one eSIM was already used', async () => {
    await ingestMarketplaceOrder('SHOPEE', 'SHP-R7', [{ lineId: '1:1', sku: 'CN-PLAN-1GB-3D', qty: 2, price: '7.32' }]);
    await markUsed(at(await unitsOf(t, 'SHOPEE', 'SHP-R7'), 0));
    await cancelOnPlatform('SHOPEE', 'SHP-R7');
    await t.jobs.drain();

    const units = await unitsOf(t, 'SHOPEE', 'SHP-R7');
    expect(units.map((u) => u.status)).toEqual(['REFUNDED', 'REFUNDED']);
    expect(units.map((u) => only(u.refundLines).usageAtRefund).sort()).toEqual(['UNUSED', 'USED']);
    expect(await erroredJobs(t)).toBe(0);
  });

  it('Lazada: the reverse order that follows a cancellation is a no-op, not a failing job', async () => {
    await ingestMarketplaceOrder('LAZADA', 'LZ-R8', [{ lineId: '81', sku: 'CN-PLAN-1GB-3D', qty: 1, price: '7.32' }]);
    await cancelOnPlatform('LAZADA', 'LZ-R8');
    t.lazada.refunds.set('REV-8', {
      channel: 'LAZADA',
      externalOrderId: 'LZ-R8',
      externalRefundId: 'REV-8',
      status: 'APPROVED',
      buyerRefundMyr: '7.32',
      items: [{ externalLineId: '81', quantity: 1 }],
    });
    await t.jobs.enqueue(t.prisma, JOBS.channelFetchRefund, { channel: 'LAZADA', externalOrderId: 'LZ-R8', externalRefundId: 'REV-8' });
    await t.jobs.drain();

    expect((await onlyUnit(t, 'LAZADA', 'LZ-R8')).status).toBe('REFUNDED');
    expect(await erroredJobs(t)).toBe(0);
    const refunds = await t.prisma.refund.findMany({ where: { order: { externalOrderId: 'LZ-R8' } }, include: { lines: true } });
    expect(refunds.map((r) => [r.externalRefundId, r.lines.length])).toEqual([['cancel', 1]]);
  });
});
