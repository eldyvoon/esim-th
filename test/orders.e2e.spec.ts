import { z } from 'zod';
import { lazadaPushSignature } from '../src/channels/lazada/lazada.gateway';
import { shopeePushSignature } from '../src/channels/shopee/shopee.gateway';
import { must } from '../src/common/assert';
import { JOBS } from '../src/jobs/jobs.service';
import { FakeProviderClient } from '../src/provider/fake-provider.client';
import {
  at,
  bodyOf,
  createTestApp,
  env,
  erroredJobs,
  fulfilEverything,
  makeJobsDue,
  onlyProviderOrder,
  onlyUnit,
  placeWebsiteOrder,
  resetOrders,
  TestApp,
  unitsOf,
} from './test-app';

const PROVIDER_ACK = { code: '0000', msg: 'success' };

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(() => t.close());
beforeEach(async () => {
  await resetOrders(t.prisma);
  t.provider.orders.clear();
  t.provider.createCalls.length = 0;
  t.provider.nextCreateFailures.length = 0;
  t.delivery.sent.length = 0;
  t.shopee.orders.clear();
  t.shopee.fulfilled.length = 0;
  t.shopee.settlements.clear();
  t.lazada.orders.clear();
  t.lazada.settlements.clear();
});

/** Puts an order on the fake Shopee platform and sends the signed code-3 push for it. */
async function shopeePush(orderSn: string, status: string, items: { sku: string; qty: number; price: number }[], updateTime = 1) {
  t.shopee.orders.set(orderSn, {
    channel: 'SHOPEE',
    externalOrderId: orderSn,
    channelStatus: status,
    fulfillable: ['READY_TO_SHIP', 'COMPLETED'].includes(status),
    cancelled: status === 'CANCELLED',
    placedAt: new Date('2026-12-01T03:00:00Z'),
    items: items.map((i, n) => ({ externalLineId: `${n}:1`, sellerSku: i.sku, quantity: i.qty, unitPriceMyr: i.price.toFixed(2) })),
  });
  const body = JSON.stringify({ code: 3, shop_id: 1, timestamp: 1, data: { ordersn: orderSn, status, update_time: updateTime } });
  const auth = shopeePushSignature(env('SHOPEE_PUSH_URL'), body, env('SHOPEE_PARTNER_KEY'));
  return t.http().post('/webhooks/shopee').set('Content-Type', 'application/json').set('Authorization', auth).send(body);
}

function postProvider(webhook: Record<string, unknown>) {
  return t.http().post('/webhooks/provider').send(webhook);
}

describe('website order → provider → delivery', () => {
  it('buys one eSIM per unit, stores the QR code on each unit and delivers each once', async () => {
    await placeWebsiteOrder(t, 'W-100', [{ sku: 'TH-DAY-1GB-5D', quantity: 2 }, { sku: 'CN-PLAN-5GB-7D', quantity: 1 }], '64.56');
    await fulfilEverything(t);

    const units = await unitsOf(t, 'WEBSITE', 'W-100');
    expect(units.map((u) => u.status)).toEqual(['DELIVERED', 'DELIVERED', 'DELIVERED']);
    expect(units.every((u) => u.qrCode?.startsWith('LPA:1$') && u.iccid)).toBe(true);
    expect(new Set(units.map((u) => u.iccid)).size).toBe(3);
    expect(t.provider.createCalls).toHaveLength(3);
    expect(t.delivery.sent.map((m) => m.unitId).sort()).toEqual(units.map((u) => u.id).sort());

    const view = z
      .object({ items: z.array(z.object({ esims: z.array(z.object({ unitId: z.string(), qrCode: z.string().nullable() })) })) })
      .parse(bodyOf(await t.http().get('/website/orders/W-100')));
    const shown = view.items.flatMap((i) => i.esims);
    expect(shown.map((e) => e.qrCode).sort()).toEqual(units.map((u) => u.qrCode).sort());
  });

  it('rejects an order whose paid amount does not match our prices', async () => {
    const res = await t.http().post('/website/orders').send({
      orderId: 'W-BAD',
      buyer: { email: 'b@example.com' },
      items: [{ sku: 'TH-DAY-1GB-5D', quantity: 1 }],
      payment: { reference: 'p', amountMyr: '1.00' },
    });
    expect(res.status).toBe(409);
  });
});

describe('duplicates and retries', () => {
  it('the same website order posted twice creates one order, one set of units, one purchase each', async () => {
    const items = [{ sku: 'TH-DAY-1GB-5D', quantity: 2 }];
    await Promise.all([placeWebsiteOrder(t, 'W-200', items, '35.28'), placeWebsiteOrder(t, 'W-200', items, '35.28')]);
    await placeWebsiteOrder(t, 'W-200', items, '35.28');
    await fulfilEverything(t);

    expect(await t.prisma.order.count()).toBe(1);
    const units = await unitsOf(t, 'WEBSITE', 'W-200');
    expect(units).toHaveLength(2);
    expect(units.flatMap((u) => u.purchases)).toHaveLength(2);
    expect(t.provider.createCalls).toHaveLength(2);
    expect(t.delivery.sent).toHaveLength(2);
  });

  it('a provider webhook delivered twice issues and delivers the eSIM once', async () => {
    await placeWebsiteOrder(t, 'W-300', [{ sku: 'SG-PLAN-3GB-7D', quantity: 1 }], '14.76');
    await t.jobs.drain();
    const webhook = t.provider.issue(onlyProviderOrder(t).orderNo);

    for (let i = 0; i < 2; i++) expect(bodyOf(await postProvider(webhook))).toEqual(PROVIDER_ACK);
    await t.jobs.drain();
    // The provider retries after we already delivered.
    expect(bodyOf(await postProvider(webhook))).toEqual(PROVIDER_ACK);
    await t.jobs.drain();

    expect(t.delivery.sent).toHaveLength(1);
    expect(await t.prisma.job.count({ where: { type: JOBS.esimDeliver.type } })).toBe(1);
    expect((await onlyUnit(t, 'WEBSITE', 'W-300')).status).toBe('DELIVERED');
  });

  it('a timeout on order/create is retried with the same idempotency key', async () => {
    t.provider.nextCreateFailures.push(FakeProviderClient.timeout(), FakeProviderClient.timeout());
    await placeWebsiteOrder(t, 'W-400', [{ sku: 'VN-PLAN-1GB-3D', quantity: 1 }], '7.56');
    for (let i = 0; i < 3; i++) {
      await t.jobs.drain();
      await makeJobsDue(t);
    }

    const keys = t.provider.createCalls.map((c) => c.idempotencyKey);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
    expect(t.provider.orders.size).toBe(1);
    expect((await onlyUnit(t, 'WEBSITE', 'W-400')).status).toBe('PURCHASING');
  });

  it('a failed issue (5044 no card) is retried as a new attempt with a new key, then succeeds', async () => {
    await placeWebsiteOrder(t, 'W-500', [{ sku: 'VN-PLAN-1GB-3D', quantity: 1 }], '7.56');
    await t.jobs.drain();
    await postProvider(t.provider.failIssue(onlyProviderOrder(t).orderNo, '5044', 'no card'));
    await makeJobsDue(t);
    await fulfilEverything(t);

    const unit = await onlyUnit(t, 'WEBSITE', 'W-500');
    expect(unit.purchases.map((p) => [p.attempt, p.status, p.errorCode])).toEqual([
      [1, 'FAILED', '5044'],
      [2, 'ISSUED', null],
    ]);
    expect(at(unit.purchases, 0).idempotencyKey).not.toBe(at(unit.purchases, 1).idempotencyKey);
    expect(unit.status).toBe('DELIVERED');
  });

  it('a permanent provider error (4013 not on sale) fails the unit and takes the product off sale', async () => {
    t.provider.nextCreateFailures.push(FakeProviderClient.businessError('4013'));
    await placeWebsiteOrder(t, 'W-600', [{ sku: 'VN-PLAN-1GB-3D', quantity: 1 }], '7.56');
    await t.jobs.drain();

    const unit = await onlyUnit(t, 'WEBSITE', 'W-600');
    expect(unit.status).toBe('FAILED');
    expect(unit.purchases).toHaveLength(1);
    const product = await t.prisma.providerProduct.findUniqueOrThrow({ where: { productCode: unit.orderItem.productCode } });
    expect(product.onSale).toBe(false);
    const again = await t.http().post('/website/orders').send({
      orderId: 'W-601',
      buyer: { email: 'b@example.com' },
      items: [{ sku: 'VN-PLAN-1GB-3D', quantity: 1 }],
      payment: { reference: 'p601', amountMyr: '7.56' },
    });
    expect(again.status).toBe(404);
  });

  it('rejects a provider webhook with a bad signature, without writing anything, and acknowledges unknown orders', async () => {
    await placeWebsiteOrder(t, 'W-700', [{ sku: 'VN-PLAN-1GB-3D', quantity: 1 }], '7.56');
    await t.jobs.drain();
    const forged = { ...t.provider.issue(onlyProviderOrder(t).orderNo), sign: '0'.repeat(32) };
    expect((await postProvider(forged)).status).toBe(401);
    expect((await onlyUnit(t, 'WEBSITE', 'W-700')).status).toBe('PURCHASING');
    expect(await t.prisma.providerWebhookEvent.count()).toBe(0);

    const stranger = new FakeProviderClient(env('PROVIDER_WEBHOOK_SECRET'));
    const { orderNo } = await stranger.createOrder({ productCode: 'X', channelOrderNo: 'NOT-OURS', idempotencyKey: '00000000-0000-4000-8000-000000000000' });
    expect(bodyOf(await postProvider(stranger.issue(must(orderNo, 'orderNo'))))).toEqual(PROVIDER_ACK);
  });

  it('reconciles a purchase whose webhook never arrives by asking the provider', async () => {
    await placeWebsiteOrder(t, 'W-800', [{ sku: 'VN-PLAN-1GB-3D', quantity: 1 }], '7.56');
    await t.jobs.drain();
    t.provider.issue(onlyProviderOrder(t).orderNo); // issued on the provider side, webhook lost
    await makeJobsDue(t);
    await t.jobs.drain();
    expect((await onlyUnit(t, 'WEBSITE', 'W-800')).status).toBe('DELIVERED');
  });

  it('keeps retrying a reconcile while the provider has not issued the eSIM', async () => {
    await placeWebsiteOrder(t, 'W-810', [{ sku: 'VN-PLAN-1GB-3D', quantity: 1 }], '7.56');
    await t.jobs.drain();
    await makeJobsDue(t);
    await t.jobs.drain();

    const unit = await onlyUnit(t, 'WEBSITE', 'W-810');
    expect(unit.status).toBe('PURCHASING');
    expect(unit.purchases.map((p) => p.status)).toEqual(['SUBMITTED']);
    const job = await t.prisma.job.findFirstOrThrow({ where: { type: JOBS.providerReconcile.type } });
    expect(job.status).toBe('PENDING');
    expect(typeof job.lastError).toBe('string');
  });

  it('fails a reconcile when the provider abandoned the order or the profile failed', async () => {
    await placeWebsiteOrder(t, 'W-820', [{ sku: 'VN-PLAN-1GB-3D', quantity: 1 }], '7.56');
    await placeWebsiteOrder(t, 'W-821', [{ sku: 'VN-PLAN-1GB-3D', quantity: 1 }], '7.56');
    await t.jobs.drain();
    const abandonedPurchase = must((await onlyUnit(t, 'WEBSITE', 'W-820')).purchases[0], 'purchase');
    const failedPurchase = must((await onlyUnit(t, 'WEBSITE', 'W-821')).purchases[0], 'purchase');
    t.provider.byChannelOrderNo(abandonedPurchase.channelOrderNo).orderStatus = 'ABANDON';
    t.provider.byChannelOrderNo(failedPurchase.channelOrderNo).profileStatus = 'failed';
    await makeJobsDue(t);
    await t.jobs.drain();

    const abandoned = await onlyUnit(t, 'WEBSITE', 'W-820');
    const profileFailed = await onlyUnit(t, 'WEBSITE', 'W-821');
    expect(abandoned.status).toBe('FAILED');
    expect(abandoned.purchases.map((p) => p.errorCode)).toEqual(['ABANDON']);
    expect(profileFailed.status).toBe('FAILED');
    expect(profileFailed.purchases.map((p) => p.errorCode)).toEqual(['failed']);
    expect(await erroredJobs(t)).toBe(0);
  });

  it('a job that exhausted its attempts can be retried by an operator', async () => {
    await placeWebsiteOrder(t, 'W-850', [{ sku: 'VN-PLAN-1GB-3D', quantity: 1 }], '7.56');
    await t.prisma.job.updateMany({ where: { type: JOBS.providerPurchase.type }, data: { status: 'FAILED', lastError: 'provider down' } });

    const failed = z.array(z.object({ id: z.string(), type: z.string() })).parse(bodyOf(await t.http().get('/admin/jobs/failed')));
    const job = failed.find((j) => j.type === JOBS.providerPurchase.type);
    expect(job).toBeDefined();
    expect((await t.http().post(`/admin/jobs/${must(job, 'failed job').id}/retry`)).status).toBe(200);
    await fulfilEverything(t);
    expect((await onlyUnit(t, 'WEBSITE', 'W-850')).status).toBe('DELIVERED');
  });
});

describe('marketplace orders', () => {
  it('Shopee: a push fetches the order; repeated and later pushes never buy again; fulfilment is confirmed', async () => {
    const items = [{ sku: 'TH-DAY-1GB-5D', qty: 3, price: 17.64 }];
    expect((await shopeePush('SHP1', 'UNPAID', items)).status).toBe(204);
    await t.jobs.drain();
    expect(await unitsOf(t, 'SHOPEE', 'SHP1')).toHaveLength(0); // not paid yet

    await shopeePush('SHP1', 'READY_TO_SHIP', items, 2);
    await shopeePush('SHP1', 'READY_TO_SHIP', items, 2);
    await fulfilEverything(t);
    await shopeePush('SHP1', 'COMPLETED', items, 3);
    await t.jobs.drain();

    const units = await unitsOf(t, 'SHOPEE', 'SHP1');
    expect(units.map((u) => u.status)).toEqual(['DELIVERED', 'DELIVERED', 'DELIVERED']);
    expect(t.provider.createCalls).toHaveLength(3);
    expect(t.shopee.fulfilled).toEqual(['SHP1']);
  });

  it('Shopee: rejects a push with a bad signature', async () => {
    const res = await t.http().post('/webhooks/shopee').set('Content-Type', 'application/json').set('Authorization', 'bad').send('{"code":3}');
    expect(res.status).toBe(401);
  });

  it('Lazada: a signed trade-order push ingests one unit per order item', async () => {
    t.lazada.orders.set('LZ1', {
      channel: 'LAZADA',
      externalOrderId: 'LZ1',
      channelStatus: 'pending',
      fulfillable: true,
      cancelled: false,
      placedAt: new Date(),
      items: ['11', '12'].map((id) => ({ externalLineId: id, sellerSku: 'CN-PLAN-5GB-7D', quantity: 1, unitPriceMyr: '29.28' })),
    });
    const body = JSON.stringify({ seller_id: '1', message_type: 0, timestamp: 1, data: { trade_order_id: 'LZ1', order_status: 'pending', status_update_time: 1 } });
    const auth = lazadaPushSignature(env('LAZADA_APP_KEY'), body, env('LAZADA_APP_SECRET'));
    const res = await t.http().post('/webhooks/lazada').set('Content-Type', 'application/json').set('Authorization', auth).send(body);
    expect(res.status).toBe(200);
    await fulfilEverything(t);
    expect((await unitsOf(t, 'LAZADA', 'LZ1')).map((u) => u.status)).toEqual(['DELIVERED', 'DELIVERED']);
  });
});

describe('Shopee escrow that is not ready when the order completes', () => {
  it('asks again later, then stores the escrow once it exists', async () => {
    await shopeePush('SHP-ESC', 'COMPLETED', [{ sku: 'TH-DAY-1GB-5D', qty: 1, price: 17.64 }]);
    await fulfilEverything(t);

    const order = await t.prisma.order.findFirstOrThrow({ where: { externalOrderId: 'SHP-ESC' } });
    expect(await t.prisma.channelTransaction.count({ where: { orderId: order.id } })).toBe(0);
    const waiting = await t.prisma.job.findMany({ where: { type: JOBS.channelSyncSettlement.type, status: 'PENDING' } });
    expect(waiting).toHaveLength(1);
    expect(must(waiting[0], 'settlement retry').runAt.getTime()).toBeGreaterThan(Date.now() + 60_000);

    t.shopee.settlements.set('SHP-ESC', [
      { source: 'SHOPEE_ESCROW', externalId: 'SHP-ESC:escrow_amount', type: 'ESCROW_AMOUNT', amountMyr: '15.00', occurredAt: new Date() },
    ]);
    await makeJobsDue(t);
    await t.jobs.drain();
    expect(await t.prisma.channelTransaction.count({ where: { orderId: order.id, source: 'SHOPEE_ESCROW' } })).toBe(1);
    expect(await t.prisma.job.count({ where: { type: JOBS.channelSyncSettlement.type, status: 'PENDING' } })).toBe(0);
  });
});

describe('Lazada pushes we do not handle', () => {
  it('are acknowledged and ignored, so Lazada does not retry or disable the push', async () => {
    const body = JSON.stringify({ seller_id: '1', message_type: 3, timestamp: 1, data: { item_id: 99 } });
    const auth = lazadaPushSignature(env('LAZADA_APP_KEY'), body, env('LAZADA_APP_SECRET'));
    const res = await t.http().post('/webhooks/lazada').set('Content-Type', 'application/json').set('Authorization', auth).send(body);
    expect(res.status).toBe(200);
    expect(await t.prisma.job.count()).toBe(0);
  });
});

describe('partial outcomes on marketplaces', () => {
  it('Lazada: no eSIM is bought for an order item cancelled on the platform', async () => {
    t.lazada.orders.set('LZ2', {
      channel: 'LAZADA',
      externalOrderId: 'LZ2',
      channelStatus: 'pending,canceled',
      fulfillable: true,
      cancelled: false,
      placedAt: new Date(),
      items: [
        { externalLineId: '21', sellerSku: 'CN-PLAN-5GB-7D', quantity: 1, unitPriceMyr: '29.28' },
        { externalLineId: '22', sellerSku: 'CN-PLAN-5GB-7D', quantity: 1, unitPriceMyr: '29.28', cancelled: true },
      ],
    });
    await t.jobs.enqueue(t.prisma, JOBS.channelFetchOrder, { channel: 'LAZADA', externalOrderId: 'LZ2' });
    await fulfilEverything(t);
    expect((await unitsOf(t, 'LAZADA', 'LZ2')).map((u) => [u.orderItem.externalLineId, u.status])).toEqual([['21', 'DELIVERED']]);
    expect(t.provider.createCalls).toHaveLength(1);
    expect(t.lazada.fulfilledLines.get('LZ2')).toEqual(['21']);
  });

  it('Shopee: a failed eSIM holds back "shipped" until it is refunded', async () => {
    t.provider.nextCreateFailures.push(FakeProviderClient.businessError('1003'));
    await shopeePush('SHP2', 'READY_TO_SHIP', [{ sku: 'TH-DAY-1GB-5D', qty: 2, price: 17.64 }]);
    await fulfilEverything(t);
    expect((await unitsOf(t, 'SHOPEE', 'SHP2')).map((u) => u.status).sort()).toEqual(['DELIVERED', 'FAILED']);
    expect(t.shopee.fulfilled).toEqual([]);

    t.shopee.putRefund({
      channel: 'SHOPEE',
      externalOrderId: 'SHP2',
      externalRefundId: 'RET-SHP2',
      status: 'APPROVED',
      buyerRefundMyr: '17.64',
      items: [{ externalLineId: '0:1', quantity: 1 }],
    });
    await t.jobs.enqueue(t.prisma, JOBS.channelFetchRefund, { channel: 'SHOPEE', externalOrderId: 'SHP2', externalRefundId: 'RET-SHP2' });
    await t.jobs.drain();
    expect((await unitsOf(t, 'SHOPEE', 'SHP2')).map((u) => u.status).sort()).toEqual(['DELIVERED', 'REFUNDED']);
    expect(t.shopee.fulfilled).toEqual(['SHP2']);
    expect(await erroredJobs(t)).toBe(0);
  });
});

describe('a late success for an attempt we had given up on', () => {
  it('issues the unit and cancels the queued retry instead of buying a second eSIM', async () => {
    await placeWebsiteOrder(t, 'W-900', [{ sku: 'VN-PLAN-1GB-3D', quantity: 1 }], '7.56');
    await t.jobs.drain();
    const first = onlyProviderOrder(t);
    const success = t.provider.issue(first.orderNo);
    await postProvider(t.provider.failIssue(first.orderNo, '5044'));
    await postProvider(success);
    await makeJobsDue(t);
    await t.jobs.drain();

    const unit = await onlyUnit(t, 'WEBSITE', 'W-900');
    expect(unit.purchases.map((p) => [p.attempt, p.status, p.errorCode])).toEqual([
      [1, 'ISSUED', '5044'],
      [2, 'FAILED', 'NOT_NEEDED'],
    ]);
    expect(t.provider.createCalls).toHaveLength(1);
    expect(t.delivery.sent).toHaveLength(1);
  });
});
