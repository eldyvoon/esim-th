import { z } from 'zod';
import { must } from '../src/common/assert';
import { JOBS } from '../src/jobs/jobs.service';
import { bodyOf, createTestApp, erroredJobs, fulfilEverything, placeWebsiteOrder, resetOrders, TestApp } from './test-app';

const Listing = z.object({
  id: z.string(),
  title: z.string(),
  variations: z.array(z.object({ sellerSku: z.string(), priceMyr: z.string(), stock: z.number() })),
});
const ListingsPage = z.object({
  total: z.number(),
  limit: z.number(),
  offset: z.number(),
  items: z.array(Listing),
});
const listingsOf = async (channel: string) => ListingsPage.parse(bodyOf(await t.http().get(`/admin/listings?channel=${channel}`))).items;

const ReportRows = z.array(
  z.object({
    channel: z.string(),
    destination: z.string(),
    esimsSold: z.number(),
    revenueMyr: z.string(),
    esimCostMyr: z.string(),
    profitMyr: z.string(),
    refundRatePct: z.string(),
  }),
);

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(() => t.close());
beforeEach(async () => {
  await resetOrders(t.prisma);
  t.shopee.pricePushes.length = 0;
  t.provider.orders.clear();
});

async function variation(channel: 'SHOPEE' | 'WEBSITE', sellerSku: string) {
  return t.prisma.listingVariation.findFirstOrThrow({ where: { channel, sellerSku }, orderBy: { listingId: { sort: 'asc', nulls: 'last' } } });
}

async function websitePrice(sellerSku: string): Promise<string> {
  return must(
    (await listingsOf('WEBSITE')).flatMap((l) => l.variations).find((v) => v.sellerSku === sellerSku),
    `website SKU ${sellerSku}`,
  ).priceMyr;
}

/** Gives a Shopee SKU and its listing marketplace ids, as if published. */
async function publish(sellerSku: string) {
  const v = await variation('SHOPEE', sellerSku);
  await t.prisma.listing.update({ where: { id: must(v.listingId, 'listingId') }, data: { externalItemId: '1001' } });
  await t.prisma.listingVariation.update({ where: { id: v.id }, data: { externalSkuId: '2002' } });
  return v;
}

describe('admin prices', () => {
  it('a price that would break Shopee’s 7× rule for the listing is refused', async () => {
    // CN data plan 1–5GB listing: 7.32 – 31.44 MYR. 60.00 would make it 8.2×.
    const v = await variation('SHOPEE', 'CN-PLAN-5GB-30D');
    expect((await t.http().put(`/admin/variations/${v.id}/price`).send({ priceMyr: '60.00' })).status).toBe(422);
  });

  it('a price change on Shopee is pushed to the platform once, only for that channel', async () => {
    const v = await publish('CN-PLAN-5GB-30D');
    const res = await t.http().put(`/admin/variations/${v.id}/price`).send({ priceMyr: '29.90' });
    expect(bodyOf(res)).toEqual({ priceMyr: '29.90' });
    await t.jobs.drain();
    await t.jobs.enqueue(t.prisma, JOBS.channelPushPrice, { variationId: v.id });
    await t.jobs.drain();

    expect(t.shopee.pricePushes).toEqual([
      { target: { externalItemId: '1001', externalSkuId: '2002', sellerSku: 'CN-PLAN-5GB-30D' }, priceMyr: '29.90' },
    ]);
    expect(await websitePrice('CN-PLAN-5GB-30D')).toBe('31.44');
  });

  it('changing the default rule re-prices every SKU without an override', async () => {
    await t.http().put('/admin/pricing').send({ markup: '1.6', usdToMyr: '4.00' });
    expect(await websitePrice('CN-DAY-1GB-4D')).toBe('18.43'); // 2.88 × 1.6 × 4
  });

  it('queues one price push per default-priced marketplace SKU, and refuses a non-finite or overflowing rule', async () => {
    const overridden = await variation('SHOPEE', 'CN-PLAN-5GB-30D');
    await t.prisma.listingVariation.update({ where: { id: overridden.id }, data: { priceOverrideMyr: '29.90' } });
    const affected = await t.prisma.listingVariation.count({
      where: { channel: { not: 'WEBSITE' }, priceOverrideMyr: null, listingId: { not: null } },
    });
    expect((await t.http().put('/admin/pricing').send({ markup: '1.6', usdToMyr: '4.00' })).status).toBe(200);
    expect(await t.prisma.job.count({ where: { type: JOBS.channelPushPrice.type } })).toBe(affected);

    expect((await t.http().put('/admin/pricing').send({ markup: 'Infinity', usdToMyr: '4.00' })).status).toBe(400);
    expect((await t.http().put('/admin/pricing').send({ markup: '1.5', usdToMyr: '1e50' })).status).toBe(400);
    const rule = await t.prisma.pricingConfig.findUniqueOrThrow({ where: { id: 'default' } });
    expect(rule.markup.toFixed(1)).toBe('1.6');
    expect(rule.usdToMyr.toFixed(2)).toBe('4.00');
  });

  it('a cost change that pushes a live Shopee listing past 7× is not pushed and fails visibly', async () => {
    const v = await publish('CN-PLAN-5GB-30D');
    const cheapest = await t.prisma.providerProduct.findUniqueOrThrow({ where: { productCode: (await variation('SHOPEE', 'CN-PLAN-1GB-3D')).productCode } });
    await t.prisma.providerProduct.update({ where: { productCode: cheapest.productCode }, data: { netPriceUsd: '0.50' } });
    try {
      await t.jobs.enqueue(t.prisma, JOBS.channelPushPrice, { variationId: v.id });
      await t.jobs.drain();
      expect(t.shopee.pricePushes).toEqual([]);
      expect(await erroredJobs(t)).toBe(1);
    } finally {
      await t.prisma.providerProduct.update({ where: { productCode: cheapest.productCode }, data: { netPriceUsd: cheapest.netPriceUsd } });
    }
  });
});

describe('listing plan maintenance', () => {
  it('a mid-grid product going off sale stays on its Shopee listing at stock 0', async () => {
    const sku = 'CN-PLAN-3GB-7D'; // in the middle of the China data-plan grid
    const before = await variation('SHOPEE', sku);
    const home = must(before.listingId, 'listingId');
    const groupKey = (await t.prisma.listing.findUniqueOrThrow({ where: { id: home } })).groupKey;
    await t.prisma.providerProduct.update({ where: { productCode: before.productCode }, data: { onSale: false } });
    try {
      for (let i = 0; i < 2; i++) expect((await t.http().post('/admin/listing-plans/SHOPEE/apply')).status).toBe(200);
      expect(await variation('SHOPEE', sku)).toMatchObject({ listingId: home });
      expect((await t.prisma.listing.findUniqueOrThrow({ where: { id: home } })).status).toBe('ACTIVE');
      expect((await t.prisma.listing.findUniqueOrThrow({ where: { id: home } })).groupKey).toBe(groupKey);
      expect((await listingsOf('SHOPEE')).flatMap((l) => l.variations).find((v) => v.sellerSku === sku)?.stock).toBe(0);
    } finally {
      await t.prisma.providerProduct.update({ where: { productCode: before.productCode }, data: { onSale: true } });
      await t.http().post('/admin/listing-plans/SHOPEE/apply');
    }
    expect(await variation('SHOPEE', sku)).toMatchObject({ listingId: home });
    expect((await listingsOf('SHOPEE')).flatMap((l) => l.variations).find((v) => v.sellerSku === sku)?.stock).toBe(1);
  });
});

describe('re-planning a published channel', () => {
  it('a SKU that moves to another listing loses its old marketplace ids and push state', async () => {
    const v = await publish('CN-PLAN-5GB-30D');
    const home = must(v.listingId, 'listingId');
    const other = await t.prisma.listing.findFirstOrThrow({ where: { channel: 'SHOPEE', id: { not: home } } });
    // As if an earlier plan had put it elsewhere: the next apply moves it to its planned listing.
    await t.prisma.listingVariation.update({ where: { id: v.id }, data: { listingId: other.id, tier1Index: 99, lastPushedPriceMyr: '31.44' } });
    try {
      await t.http().post('/admin/listing-plans/SHOPEE/apply');
      const moved = await variation('SHOPEE', 'CN-PLAN-5GB-30D');
      expect(moved).toMatchObject({ listingId: home, externalSkuId: null, lastPushedPriceMyr: null });
    } finally {
      await t.http().post('/admin/listing-plans/SHOPEE/apply');
    }
  });

  it('re-applying an unchanged plan keeps marketplace ids', async () => {
    const v = await publish('CN-PLAN-5GB-30D');
    await t.http().post('/admin/listing-plans/SHOPEE/apply');
    expect((await variation('SHOPEE', 'CN-PLAN-5GB-30D')).externalSkuId).toBe('2002');
    expect((await variation('SHOPEE', 'CN-PLAN-5GB-30D')).listingId).toBe(v.listingId);
  });
});

describe('daily profit report', () => {
  it('groups by Malaysia day, channel and destination', async () => {
    await placeWebsiteOrder(t, 'W-REP', [{ sku: 'TH-DAY-1GB-5D', quantity: 2 }, { sku: 'CN-PLAN-5GB-7D', quantity: 1 }], '64.56', '1.94');
    await fulfilEverything(t);
    const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    const rows = ReportRows.parse(bodyOf(await t.http().get(`/admin/reports/daily-profit?from=${today}&to=${today}`)));
    expect(rows.map((r) => [r.channel, r.destination, r.esimsSold])).toEqual([
      ['WEBSITE', 'CN', 1],
      ['WEBSITE', 'TH', 2],
    ]);
    // Revenue 64.56 − 1.94 fee split by gross share (35.28 / 64.56); cost 2 × 2.94 USD × 4.
    expect(rows.find((r) => r.destination === 'TH')).toMatchObject({ revenueMyr: '34.22', esimCostMyr: '23.52', profitMyr: '10.70', refundRatePct: '0.0' });
  });

  it('rejects a date that does not exist, an inverted range, and a range longer than 93 days', async () => {
    expect((await t.http().get('/admin/reports/daily-profit?from=2026-02-31&to=2026-03-01')).status).toBe(400);
    expect((await t.http().get('/admin/reports/daily-profit?from=2026-04-04&to=2026-01-01')).status).toBe(400);
    expect((await t.http().get('/admin/reports/daily-profit?from=2026-01-01&to=2026-04-04')).status).toBe(400);
    expect((await t.http().get('/admin/reports/daily-profit?from=2026-01-01&to=2026-04-03')).status).toBe(200);
  });
});
