import { loadCatalogueFile } from '../../catalogue/catalogue-file';
import { destinationFor } from '../../catalogue/provider-product';
import { must } from '../../common/assert';
import { Decimal } from '../../common/money';
import { CHANNEL_RULES, withinPriceRatio, type ChannelListingRules } from './channel-rules';
import { checkPlan, toPlannerProducts } from './plan-report';
import { findPriceInversions, planChannelListings, productsForPlan, PlannerProduct } from './plan-listings';

const rule = { markup: '1.5', usdToMyr: '4.00' };
const catalogue = loadCatalogueFile();
const products = toPlannerProducts(catalogue, rule);

describe('listing plan on the real catalogue', () => {
  it.each(['SHOPEE', 'LAZADA', 'WEBSITE'] as const)('%s: every product listed exactly once, within limits', (channel) => {
    const plan = planChannelListings(products, CHANNEL_RULES[channel]);
    expect(checkPlan(plan, 570)).toEqual([]);
    expect(plan.dropped).toEqual([]);
  });

  it('Shopee: 34 listings, each ≤ 50 SKUs and within the 6.5× plan ratio', () => {
    const plan = planChannelListings(products, CHANNEL_RULES.SHOPEE);
    expect(plan.listings).toHaveLength(34);
    for (const l of plan.listings) {
      expect(l.variations.length).toBeLessThanOrEqual(50);
      expect(withinPriceRatio(l.minPriceSen, l.maxPriceSen, new Decimal('6.5'))).toBe(true);
      expect(l.variations.length).toBe(l.tier1.options.length * l.tier2.options.length);
    }
  });

  it('Shopee: a 7-day SG, TH or VN day pass shows every data tier on one page', () => {
    const plan = planChannelListings(products, CHANNEL_RULES.SHOPEE);
    for (const code of ['SG', 'TH', 'VN']) {
      const pages = plan.listings.filter(
        (l) => l.destination.code === code && l.productType === 'DAILY_PACK' && l.tier2.options.includes('7 Days'),
      );
      expect(pages).toHaveLength(1);
      expect(must(pages[0], '7-day page').tier1.options).toEqual(['1GB/Day', '2GB/Day', '3GB/Day', 'Unlimited']);
    }
  });

  it('Shopee: China data plans match the example in the brief', () => {
    const plan = planChannelListings(products, CHANNEL_RULES.SHOPEE);
    const china = plan.listings.filter((l) => l.destination.code === 'CN' && l.productType === 'DATA_PACK');
    expect(china.map((l) => [l.tier1.options, l.variations.length, l.minPriceSen, l.maxPriceSen])).toEqual([
      [['1GB', '3GB', '5GB'], 18, 732, 3144],
      [['10GB', '20GB', '30GB', '50GB'], 24, 4392, 23040],
    ]);
  });

  it('Lazada: one listing per destination and type, except HK & Macau day passes (120 SKUs) split in two', () => {
    const plan = planChannelListings(products, CHANNEL_RULES.LAZADA);
    expect(plan.listings).toHaveLength(11);
    const hk = plan.listings.filter((l) => l.destination.code === 'HK-MO' && l.productType === 'DAILY_PACK');
    expect(hk.map((l) => l.variations.length)).toEqual([60, 60]);
  });

  it('Website: one listing per destination and type', () => {
    expect(planChannelListings(products, CHANNEL_RULES.WEBSITE).listings).toHaveLength(10);
  });

  it('is deterministic (group keys are stable across runs)', () => {
    const keys = () => planChannelListings(products, CHANNEL_RULES.SHOPEE).listings.map((l) => l.groupKey);
    expect(keys()).toEqual(keys());
  });

  it('finds the China 1GB 5-day plan that costs more than the 7-day one', () => {
    expect(findPriceInversions(products).map((i) => i.message)).toEqual([
      'CN-PLAN-1GB-5D (8.76) costs at least as much as CN-PLAN-1GB-7D (8.4), which offers as much or more.',
    ]);
  });
});

describe('planner edge cases', () => {
  const th = destinationFor(['TH']);
  const p = (code: string, dataGb: number, days: number, priceSen: number): PlannerProduct => ({
    productCode: code,
    type: 'DATA_PACK',
    destination: th,
    dataMb: dataGb * 1024,
    dataLabel: `${dataGb}GB`,
    usageDays: days,
    priceSen,
  });

  it('keeps the cheaper of two products for the same data and days and reports the other', () => {
    const plan = planChannelListings([p('A', 1, 7, 1000), p('B', 1, 7, 900)], CHANNEL_RULES.SHOPEE);
    expect(plan.listings.flatMap((l) => l.variations.map((v) => v.productCode))).toEqual(['B']);
    expect(plan.dropped.map((d) => d.productCode)).toEqual(['A']);
  });

  it('never plans a Shopee listing with holes in the Data × Days grid', () => {
    // 1GB has 3 and 7 days, 3GB only 7 days: a 2×2 listing would have a hole.
    const plan = planChannelListings([p('a', 1, 3, 500), p('b', 1, 7, 600), p('c', 3, 7, 900)], CHANNEL_RULES.SHOPEE);
    for (const l of plan.listings) expect(l.variations.length).toBe(l.tier1.options.length * l.tier2.options.length);
    expect(plan.listings.flatMap((l) => l.variations)).toHaveLength(3);
  });

  it('splits when the price range is over 7×', () => {
    const plan = planChannelListings([p('a', 1, 7, 100), p('b', 50, 7, 800)], CHANNEL_RULES.SHOPEE);
    expect(plan.listings).toHaveLength(2);
    expect(planChannelListings([p('a', 1, 7, 100), p('b', 50, 7, 800)], CHANNEL_RULES.LAZADA).listings).toHaveLength(1);
  });
});

describe('price-ratio headroom', () => {
  const th = destinationFor(['TH']);
  const p = (code: string, dataGb: number, days: number, priceSen: number): PlannerProduct => ({
    productCode: code,
    type: 'DATA_PACK',
    destination: th,
    dataMb: dataGb * 1024,
    dataLabel: `${dataGb}GB`,
    usageDays: days,
    priceSen,
  });

  it('treats 6.5× as inside the plan and one sen over as outside', () => {
    expect(withinPriceRatio(100, 650, new Decimal('6.5'))).toBe(true);
    expect(withinPriceRatio(100, 651, new Decimal('6.5'))).toBe(false);
    // 6.9× still fits the platform cap. The planner must not use that cap.
    expect(withinPriceRatio(100, 690, new Decimal(7))).toBe(true);
    expect(withinPriceRatio(100, 690, new Decimal('6.5'))).toBe(false);
  });

  it('does not follow the IEEE product at a fractional boundary', () => {
    // 330 × 6.1 is 2013 exactly. IEEE evaluates 6.1 * 330 as 2012.9999999999998.
    expect(withinPriceRatio(330, 2013, new Decimal('6.1'))).toBe(true);
    expect(2013 > 6.1 * 330).toBe(true);
  });

  it('splits a Shopee pair at 6.6× and keeps a pair at 6.5×', () => {
    expect(planChannelListings([p('a', 1, 7, 100), p('b', 3, 7, 650)], CHANNEL_RULES.SHOPEE).listings).toHaveLength(1);
    expect(planChannelListings([p('a', 1, 7, 100), p('b', 3, 7, 660)], CHANNEL_RULES.SHOPEE).listings).toHaveLength(2);
  });
});

describe('trip-length tiebreak', () => {
  const th = destinationFor(['TH']);
  const cell = (code: string, dataGb: number, days: number, priceSen: number): PlannerProduct => ({
    productCode: code,
    type: 'DATA_PACK',
    destination: th,
    dataMb: dataGb * 1024,
    dataLabel: `${dataGb}GB`,
    usageDays: days,
    priceSen,
  });
  const rules: ChannelListingRules = {
    channel: 'SHOPEE',
    maxTiers: 2,
    maxVariations: null,
    maxPriceRatio: new Decimal(7),
    planPriceRatio: new Decimal(5),
    requireCompleteGrid: true,
  };

  it('keeps both data tiers on each trip-length page when that costs no extra listing', () => {
    // The whole grid is 6×, over the 5× plan ratio, so it cannot be one page.
    // Cutting by data tier makes two pages of 3 SKUs. Cutting by days makes a page of 4 and a page of 2.
    // The larger minimum would pick the data-tier cut, and a buyer of the middle day would open two pages.
    const plan = planChannelListings(
      [
        cell('A1', 1, 3, 100),
        cell('B1', 5, 3, 200),
        cell('A2', 1, 7, 150),
        cell('B2', 5, 7, 300),
        cell('A3', 1, 15, 500),
        cell('B3', 5, 15, 600),
      ],
      rules,
    );
    expect(plan.dropped).toEqual([]);
    expect(plan.listings).toHaveLength(2);
    for (const listing of plan.listings) {
      expect(listing.tier1.options).toEqual(['1GB', '5GB']);
    }
  });
});

describe('productsForPlan', () => {
  const th = destinationFor(['TH']);
  const product = (productCode: string): PlannerProduct => ({
    productCode,
    type: 'DATA_PACK',
    destination: th,
    dataMb: 1024,
    dataLabel: '1GB',
    usageDays: 7,
    priceSen: 1000,
  });

  it('initial planning drops an off-sale product that used to be listed', () => {
    expect(productsForPlan('initial', [{ onSale: false, placed: true, product: product('A') }])).toEqual([]);
  });

  it('maintenance keeps a placed off-sale product and drops one that was never listed', () => {
    const selected = productsForPlan('maintain', [
      { onSale: false, placed: true, product: product('A') },
      { onSale: false, placed: false, product: product('B') },
      { onSale: true, placed: false, product: product('C') },
    ]);
    expect(selected.map((item) => item.productCode)).toEqual(['A', 'C']);
  });
});
