import type { Channel } from '../../generated/prisma/enums';
import type { DestinationInfo, ProductType } from '../../catalogue/provider-product';
import { first, last, must } from '../../common/assert';
import { planningPriceRatio, withinPriceRatio, type ChannelListingRules } from './channel-rules';

/** What the planner needs to know about a product: its place in the Data × Days grid and its price. */
export interface PlannerProduct {
  productCode: string;
  type: ProductType;
  destination: DestinationInfo;
  dataMb: number | null;
  dataLabel: string;
  usageDays: number;
  /** Selling price on the channel being planned, in sen. */
  priceSen: number;
}

export interface PlannedVariation {
  productCode: string;
  sellerSku: string;
  tier1Index: number;
  tier2Index: number;
  priceSen: number;
}

export interface PlannedListing {
  channel: Channel;
  groupKey: string;
  destination: DestinationInfo;
  productType: ProductType;
  title: string;
  tier1: { name: string; options: string[] };
  tier2: { name: string; options: string[] };
  variations: PlannedVariation[];
  minPriceSen: number;
  maxPriceSen: number;
}

export interface DroppedProduct {
  productCode: string;
  reason: string;
}

export interface ChannelPlan {
  channel: Channel;
  listings: PlannedListing[];
  dropped: DroppedProduct[];
}

/** Products of one destination and type laid out as rows (data tiers) × columns (day counts). */
interface Grid {
  destination: DestinationInfo;
  type: ProductType;
  dataTiers: { dataMb: number | null; label: string }[];
  days: number[];
  cells: (PlannerProduct | undefined)[][];
}

interface Rect {
  rows: [number, number];
  cols: [number, number];
  cells: PlannerProduct[];
}

interface Score {
  dropped: number;
  listings: number;
  /**
   * Pages a buyer opens to compare data options for one trip length, summed over day columns.
   * Each listing adds the number of day columns it covers. Lower keeps those data tiers on fewer pages.
   * Ranked above minSize, so a tied listing count does not split 1GB, 2GB and Unlimited apart
   * just to make the smallest page larger.
   */
  dayPages: number;
  /** Size of the smallest listing. Higher is better, and only decides after dayPages. */
  minSize: number;
}

interface Partition {
  score: Score;
  listings: Rect[];
  dropped: PlannerProduct[];
}

const EMPTY: Partition = { score: { dropped: 0, listings: 0, dayPages: 0, minSize: Infinity }, listings: [], dropped: [] };

function compare(a: Score, b: Score): number {
  return a.dropped - b.dropped || a.listings - b.listings || a.dayPages - b.dayPages || b.minSize - a.minSize;
}

function join(a: Partition, b: Partition): Partition {
  return {
    score: {
      dropped: a.score.dropped + b.score.dropped,
      listings: a.score.listings + b.score.listings,
      dayPages: a.score.dayPages + b.score.dayPages,
      minSize: Math.min(a.score.minSize, b.score.minSize),
    },
    listings: [...a.listings, ...b.listings],
    dropped: [...a.dropped, ...b.dropped],
  };
}

const asListing = (rect: Rect): Partition => ({
  score: { dropped: 0, listings: 1, dayPages: rect.cols[1] - rect.cols[0], minSize: rect.cells.length },
  listings: [rect],
  dropped: [],
});

const asDropped = (cells: PlannerProduct[]): Partition => ({
  score: { dropped: cells.length, listings: 0, dayPages: 0, minSize: Infinity },
  listings: [],
  dropped: cells,
});

function rect(grid: Grid, rows: [number, number], cols: [number, number]): Rect {
  const cells: PlannerProduct[] = [];
  for (let r = rows[0]; r < rows[1]; r++)
    for (let c = cols[0]; c < cols[1]; c++) {
      const cell = grid.cells[r]?.[c];
      if (cell) cells.push(cell);
    }
  return { rows, cols, cells };
}

function fitsRules(r: Rect, rules: ChannelListingRules): boolean {
  const n = r.cells.length;
  if (rules.maxVariations !== null && n > rules.maxVariations) return false;
  if (rules.requireCompleteGrid && n !== (r.rows[1] - r.rows[0]) * (r.cols[1] - r.cols[0])) return false;
  const ratio = planningPriceRatio(rules);
  if (ratio !== null) {
    const prices = r.cells.map((c) => c.priceSen);
    if (!withinPriceRatio(Math.min(...prices), Math.max(...prices), ratio)) return false;
  }
  return true;
}

/**
 * Best split of the grid into rectangular listings, two levels deep: the outer axis is cut into
 * contiguous bands, and each band is cut along the inner axis into contiguous ranges. Both levels
 * are solved exactly with dynamic programming. A slice is dropped only when no valid listing can
 * contain it (never, with the current rules: a single product always fits).
 */
function solve(grid: Grid, outer: 'rows' | 'cols', rules: ChannelListingRules): Partition {
  const nOuter = outer === 'rows' ? grid.dataTiers.length : grid.days.length;
  const nInner = outer === 'rows' ? grid.days.length : grid.dataTiers.length;
  const at = (o: [number, number], i: [number, number]) =>
    outer === 'rows' ? rect(grid, o, i) : rect(grid, i, o);

  // best[i] = best partition of the first i slices; each step only reads earlier entries.
  const bestBand = (band: [number, number]): Partition => {
    const best: Partition[] = [EMPTY];
    const prefix = (i: number) => must(best[i], `band prefix ${i}`);
    for (let k = 1; k <= nInner; k++) {
      let choice = join(prefix(k - 1), asDropped(at(band, [k - 1, k]).cells));
      for (let j = 0; j < k; j++) {
        const r = at(band, [j, k]);
        if (r.cells.length === 0) {
          if (compare(prefix(j).score, choice.score) < 0) choice = prefix(j);
          continue;
        }
        if (!fitsRules(r, rules)) continue;
        const candidate = join(prefix(j), asListing(r));
        if (compare(candidate.score, choice.score) < 0) choice = candidate;
      }
      best.push(choice);
    }
    return prefix(nInner);
  };

  const best: Partition[] = [EMPTY];
  const prefix = (i: number) => must(best[i], `outer prefix ${i}`);
  for (let i = 1; i <= nOuter; i++) {
    let choice = join(prefix(0), bestBand([0, i]));
    for (let j = 1; j < i; j++) {
      const candidate = join(prefix(j), bestBand([j, i]));
      if (compare(candidate.score, choice.score) < 0) choice = candidate;
    }
    best.push(choice);
  }
  return prefix(nOuter);
}

function byData(a: { dataMb: number | null }, b: { dataMb: number | null }): number {
  return (a.dataMb ?? Infinity) - (b.dataMb ?? Infinity);
}

function buildGrids(products: PlannerProduct[]): { grids: Grid[]; duplicates: DroppedProduct[] } {
  const groups = new Map<string, PlannerProduct[]>();
  for (const p of products) {
    const key = `${p.destination.code}|${p.type}`;
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }

  const grids: Grid[] = [];
  const duplicates: DroppedProduct[] = [];
  for (const [, members] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const { destination, type } = first(members, 'group member');
    const tiers = new Map<string, { dataMb: number | null; label: string }>();
    for (const p of members) tiers.set(p.dataLabel, { dataMb: p.dataMb, label: p.dataLabel });
    const dataTiers = [...tiers.values()].sort(byData);
    const days = [...new Set(members.map((p) => p.usageDays))].sort((a, b) => a - b);
    const cells = dataTiers.map(() => days.map((): PlannerProduct | undefined => undefined));

    const sorted = [...members].sort((a, b) => a.priceSen - b.priceSen || a.productCode.localeCompare(b.productCode));
    for (const p of sorted) {
      const row = must(cells[dataTiers.findIndex((t) => t.label === p.dataLabel)], `grid row ${p.dataLabel}`);
      const col = days.indexOf(p.usageDays);
      const kept = row[col];
      if (kept) {
        duplicates.push({
          productCode: p.productCode,
          reason: `Same destination, type, data and days as ${kept.productCode}, which is cheaper; one SKU per combination.`,
        });
      } else {
        row[col] = p;
      }
    }
    grids.push({ destination, type, dataTiers, days, cells });
  }
  return { grids, duplicates };
}

const dayLabel = (d: number) => (d === 1 ? '1 Day' : `${d} Days`);

function dayRange(days: number[]): string {
  const [from, to] = [first(days, 'day'), last(days, 'day')];
  return from === to ? dayLabel(from) : `${from}–${to} Days`;
}

function skuPart(label: string): string {
  return label === 'Unlimited' ? 'UNL' : label.toUpperCase();
}

export function sellerSku(p: Pick<PlannerProduct, 'destination' | 'type' | 'dataLabel' | 'usageDays'>): string {
  return [p.destination.code, p.type === 'DAILY_PACK' ? 'DAY' : 'PLAN', skuPart(p.dataLabel), `${p.usageDays}D`].join(
    '-',
  );
}

function listingTitle(grid: Grid, dataLabels: string[], days: number[]): string {
  const where = `${grid.destination.name} eSIM`;
  if (grid.type === 'DAILY_PACK') {
    const capped = dataLabels.filter((l) => l !== 'Unlimited');
    const unlimited = capped.length < dataLabels.length;
    const data =
      capped.length === 0 ? 'Unlimited Data' : `${capped.join('/')} per Day${unlimited ? ' or Unlimited' : ''}`;
    return `${where} Day Pass ${data} · ${dayRange(days)}`;
  }
  const [smallest, largest] = [first(dataLabels, 'data tier'), last(dataLabels, 'data tier')];
  const data = smallest === largest ? smallest : `${smallest}–${largest}`;
  return `${where} Data Plan ${data} · ${dayRange(days)}`;
}

function toListing(grid: Grid, r: Rect, channel: Channel): PlannedListing {
  const tiers = grid.dataTiers.slice(r.rows[0], r.rows[1]);
  const days = grid.days.slice(r.cols[0], r.cols[1]);
  const daily = grid.type === 'DAILY_PACK';
  const variations = r.cells
    .map((p) => ({
      productCode: p.productCode,
      sellerSku: sellerSku(p),
      tier1Index: tiers.findIndex((t) => t.label === p.dataLabel),
      tier2Index: days.indexOf(p.usageDays),
      priceSen: p.priceSen,
    }))
    .sort((a, b) => a.tier1Index - b.tier1Index || a.tier2Index - b.tier2Index);
  const prices = variations.map((v) => v.priceSen);
  return {
    channel,
    groupKey: [
      grid.destination.code,
      grid.type,
      `${first(tiers, 'tier').label}-${last(tiers, 'tier').label}`,
      `${first(days, 'day')}-${last(days, 'day')}D`,
    ].join(':'),
    destination: grid.destination,
    productType: grid.type,
    title: listingTitle(
      grid,
      tiers.map((t) => t.label),
      days,
    ),
    tier1: {
      name: daily ? 'Data per Day' : 'Data',
      options: tiers.map((t) => (daily && t.label !== 'Unlimited' ? `${t.label}/Day` : t.label)),
    },
    tier2: { name: 'Days', options: days.map(dayLabel) },
    variations,
    minPriceSen: Math.min(...prices),
    maxPriceSen: Math.max(...prices),
  };
}

/**
 * Groups products into listings for one channel: one Data × Days grid per destination and type,
 * split into as few rectangular listings as the channel's limits allow. When two cuts use the same
 * number of listings, the one that keeps each trip length's data tiers on fewer pages wins.
 * Deterministic, so re-running it on an unchanged catalogue yields the same group keys.
 */
export function planChannelListings(products: PlannerProduct[], rules: ChannelListingRules): ChannelPlan {
  if (rules.maxTiers < 2) throw new Error(`${rules.channel}: the planner needs two variation tiers (Data × Days)`);
  const { grids, duplicates } = buildGrids(products);
  const listings: PlannedListing[] = [];
  const dropped: DroppedProduct[] = [...duplicates];

  for (const grid of grids) {
    const byRows = solve(grid, 'rows', rules);
    const byCols = solve(grid, 'cols', rules);
    const best = compare(byCols.score, byRows.score) < 0 ? byCols : byRows;
    const ordered = [...best.listings].sort((a, b) => a.rows[0] - b.rows[0] || a.cols[0] - b.cols[0]);
    listings.push(...ordered.map((r) => toListing(grid, r, rules.channel)));
    dropped.push(
      ...best.dropped.map((p) => ({
        productCode: p.productCode,
        reason: `Cannot be placed in any listing within ${rules.channel} limits.`,
      })),
    );
  }
  return { channel: rules.channel, listings, dropped };
}

/**
 * Which catalogue rows the planner sees.
 * Initial ignores anything off sale. Maintain keeps a product that is already on a live listing,
 * so one off-sale SKU does not open a hole in the grid.
 */
export type PlanMode = 'initial' | 'maintain';

export interface PlanCandidate {
  onSale: boolean;
  /** True when the product is already on an active listing for the channel being planned. */
  placed: boolean;
  product: PlannerProduct;
}

export function productsForPlan(mode: PlanMode, candidates: readonly PlanCandidate[]): PlannerProduct[] {
  return candidates.filter((c) => c.onSale || (mode === 'maintain' && c.placed)).map((c) => c.product);
}

export interface PriceInversion {
  productCode: string;
  dominatedBy: string;
  message: string;
}

/**
 * Products a rational buyer would never pick: another product of the same destination and type
 * gives at least as much data for at least as many days at a lower or equal price.
 */
export function findPriceInversions(products: PlannerProduct[]): PriceInversion[] {
  const out: PriceInversion[] = [];
  const cap = (p: PlannerProduct) => p.dataMb ?? Infinity;
  for (const p of products) {
    const better = products
      .filter(
        (q) =>
          q !== p &&
          q.destination.code === p.destination.code &&
          q.type === p.type &&
          cap(q) >= cap(p) &&
          q.usageDays >= p.usageDays &&
          q.priceSen <= p.priceSen &&
          (cap(q) > cap(p) || q.usageDays > p.usageDays || q.priceSen < p.priceSen),
      )
      .sort((a, b) => a.priceSen - b.priceSen)[0];
    if (better) {
      out.push({
        productCode: p.productCode,
        dominatedBy: better.productCode,
        message: `${sellerSku(p)} (${p.priceSen / 100}) costs at least as much as ${sellerSku(better)} (${better.priceSen / 100}), which offers as much or more.`,
      });
    }
  }
  return out;
}
