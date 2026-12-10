import { z } from 'zod';
import { must } from '../src/common/assert';
import { JOBS } from '../src/jobs/jobs.service';
import { at, bodyOf, createTestApp, fulfilEverything, resetOrders, TestApp, unitsOf } from './test-app';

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
  t.lazada.orders.clear();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function shopeeSku(sellerSku: string) {
  return t.prisma.listingVariation.findFirstOrThrow({ where: { channel: 'SHOPEE', sellerSku, listingId: { not: null } } });
}

describe('two concurrent price overrides in one Shopee listing', () => {
  it('the second is checked against the first, so together they cannot break 7×', async () => {
    // CN data plan 1–5GB listing: 7.32 – 31.44 MYR. 40.00 on the top SKU alone is 5.5×, 5.00 on the
    // bottom SKU alone is 6.3×, both together are 8×.
    const top = await shopeeSku('CN-PLAN-5GB-30D');
    const bottom = await shopeeSku('CN-PLAN-1GB-3D');
    const listingId = must(top.listingId, 'listingId');

    let second: Promise<{ status: number }> | undefined;
    await t.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Listing" WHERE id = ${listingId} FOR UPDATE`;
      await tx.listingVariation.update({ where: { id: top.id }, data: { priceOverrideMyr: '40.00' } });
      second = t.http().put(`/admin/variations/${bottom.id}/price`).send({ priceMyr: '5.00' }).then((res) => res);
      await sleep(500);
    });
    expect((await must(second, 'second override')).status).toBe(422);
    expect((await shopeeSku('CN-PLAN-1GB-3D')).priceOverrideMyr).toBeNull();
  });
});

describe('a Lazada order with an item cancelled before fulfilment', () => {
  it('does not count the cancelled item as sold or as revenue', async () => {
    t.lazada.orders.set('LZ-C1', {
      channel: 'LAZADA',
      externalOrderId: 'LZ-C1',
      channelStatus: 'pending,canceled',
      fulfillable: true,
      cancelled: false,
      placedAt: new Date(),
      items: [
        { externalLineId: '1', sellerSku: 'CN-PLAN-5GB-7D', quantity: 1, unitPriceMyr: '29.28' },
        { externalLineId: '2', sellerSku: 'CN-PLAN-5GB-7D', quantity: 1, unitPriceMyr: '29.28', cancelled: true },
      ],
    });
    await t.jobs.enqueue(t.prisma, JOBS.channelFetchOrder, { channel: 'LAZADA', externalOrderId: 'LZ-C1' });
    await fulfilEverything(t);

    const order = await t.prisma.order.findFirstOrThrow({ where: { externalOrderId: 'LZ-C1' } });
    expect(order.grossAmountMyr.toFixed(2)).toBe('29.28');
    const profit = z
      .object({ grossMyr: z.string(), revenue: z.object({ amountMyr: z.string() }), items: z.array(z.object({ units: z.number() })) })
      .parse(bodyOf(await t.http().get(`/admin/orders/${order.id}/profit`)));
    expect(profit.grossMyr).toBe('29.28');
    expect(profit.revenue.amountMyr).toBe('25.77'); // 29.28 × (1 − 0.12)
    expect(profit.items.map((i) => i.units).sort()).toEqual([0, 1]);

    const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    const rows = z
      .array(z.object({ channel: z.string(), esimsSold: z.number() }))
      .parse(bodyOf(await t.http().get(`/admin/reports/daily-profit?from=${today}&to=${today}`)));
    expect(rows.filter((r) => r.channel === 'LAZADA').map((r) => r.esimsSold)).toEqual([1]);
  });
});

describe('a marketplace refund of 1 of 2 eSIMs when our usage data is stale', () => {
  it('asks the provider first, then refunds the one that is really unused', async () => {
    t.shopee.orders.set('SHP-S1', {
      channel: 'SHOPEE',
      externalOrderId: 'SHP-S1',
      channelStatus: 'READY_TO_SHIP',
      fulfillable: true,
      cancelled: false,
      placedAt: new Date(),
      items: [{ externalLineId: '1:1', sellerSku: 'TH-DAY-1GB-5D', quantity: 2, unitPriceMyr: '17.64' }],
    });
    await t.jobs.enqueue(t.prisma, JOBS.channelFetchOrder, { channel: 'SHOPEE', externalOrderId: 'SHP-S1' });
    await fulfilEverything(t);

    // The buyer installed unit 1, but the provider's status webhook never reached us.
    const used = at(await unitsOf(t, 'SHOPEE', 'SHP-S1'), 1);
    must(t.provider.orders.get(must(used.providerOrderNo, 'providerOrderNo')), 'provider order').orderStatus = 'INUSE';

    t.shopee.putRefund({
      channel: 'SHOPEE',
      externalOrderId: 'SHP-S1',
      externalRefundId: 'RET-S1',
      status: 'APPROVED',
      buyerRefundMyr: '17.64',
      items: [{ externalLineId: '1:1', quantity: 1 }],
    });
    await t.jobs.enqueue(t.prisma, JOBS.channelFetchRefund, { channel: 'SHOPEE', externalOrderId: 'SHP-S1', externalRefundId: 'RET-S1' });
    await t.jobs.drain();

    const units = await unitsOf(t, 'SHOPEE', 'SHP-S1');
    expect(units.map((u) => [u.unitIndex, u.status])).toEqual([
      [0, 'REFUNDED'],
      [1, 'DELIVERED'],
    ]);
    expect(at(units, 0).refundLines.map((l) => l.usageAtRefund)).toEqual(['UNUSED']);
  });

  it('keeps an installed profile when order/orders reports a lowercase not-downloaded status', async () => {
    t.shopee.orders.set('SHP-S2', {
      channel: 'SHOPEE',
      externalOrderId: 'SHP-S2',
      channelStatus: 'READY_TO_SHIP',
      fulfillable: true,
      cancelled: false,
      placedAt: new Date(),
      items: [{ externalLineId: '1:1', sellerSku: 'TH-DAY-1GB-5D', quantity: 2, unitPriceMyr: '17.64' }],
    });
    await t.jobs.enqueue(t.prisma, JOBS.channelFetchOrder, { channel: 'SHOPEE', externalOrderId: 'SHP-S2' });
    await fulfilEverything(t);

    const installed = at(await unitsOf(t, 'SHOPEE', 'SHP-S2'), 1);
    const profile = await t.http().post('/webhooks/provider').send(t.provider.profileChanged(must(installed.iccid, 'iccid'), 'Installed'));
    expect(profile.status).toBe(200);
    const providerOrder = must(t.provider.orders.get(must(installed.providerOrderNo, 'providerOrderNo')), 'provider order');
    providerOrder.profileStatus = 'nodownload';
    providerOrder.orderStatus = 'NOTACTIVE';

    t.shopee.putRefund({
      channel: 'SHOPEE',
      externalOrderId: 'SHP-S2',
      externalRefundId: 'RET-S2',
      status: 'APPROVED',
      buyerRefundMyr: '17.64',
      items: [{ externalLineId: '1:1', quantity: 1 }],
    });
    await t.jobs.enqueue(t.prisma, JOBS.channelFetchRefund, { channel: 'SHOPEE', externalOrderId: 'SHP-S2', externalRefundId: 'RET-S2' });
    await t.jobs.drain();

    const units = await unitsOf(t, 'SHOPEE', 'SHP-S2');
    expect(units.map((u) => [u.unitIndex, u.status, u.profileState])).toEqual([
      [0, 'REFUNDED', null],
      [1, 'DELIVERED', 'Installed'],
    ]);
  });
});

describe('a website order replayed with a different payment reference', () => {
  it('records the sale once', async () => {
    const send = (reference: string) =>
      t.http().post('/website/orders').send({
        orderId: 'W-PAY',
        buyer: { email: 'b@example.com' },
        items: [{ sku: 'TH-DAY-1GB-5D', quantity: 1 }],
        payment: { reference, amountMyr: '17.64', feeMyr: '0.53' },
      });
    expect((await send('pay-a')).status).toBe(200);
    expect((await send('pay-b')).status).toBe(200);

    const order = await t.prisma.order.findFirstOrThrow({ where: { externalOrderId: 'W-PAY' }, include: { transactions: true } });
    expect(order.transactions.map((x) => [x.type, x.amountMyr.toFixed(2)]).sort()).toEqual([
      ['PAYMENT_FEE', '-0.53'],
      ['SALE', '17.64'],
    ]);
  });
});
