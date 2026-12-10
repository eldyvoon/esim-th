import { Injectable, NotFoundException } from '@nestjs/common';
import { must } from '../common/assert';
import { Prisma } from '../generated/prisma/client';
import type { Channel } from '../generated/prisma/enums';
import { effectivePriceMyr, PricingRule } from '../pricing/pricing-rule';
import { PricingService } from '../pricing/pricing.service';
import { PrismaService } from '../prisma/prisma.service';
import { CHANNEL_RULES } from './grouping/channel-rules';
import {
  ChannelPlan,
  planChannelListings,
  productsForPlan,
  type PlanCandidate,
  type PlanMode,
  type PlannerProduct,
} from './grouping/plan-listings';

const LISTING_VIEW = {
  variations: {
    include: { product: true },
    orderBy: [{ tier1Index: 'asc' }, { tier2Index: 'asc' }],
  },
} satisfies Prisma.ListingInclude;
type ListingWithVariations = Prisma.ListingGetPayload<{ include: typeof LISTING_VIEW }>;

export interface ListingView {
  id: string;
  channel: Channel;
  title: string;
  tiers: [{ name: string; options: string[] }, { name: string; options: string[] }];
  variationCount: number;
  variations: {
    id: string;
    sellerSku: string;
    productCode: string;
    tier1Option: string;
    tier2Option: string;
    priceMyr: string;
    priceOverridden: boolean;
    /** 1 while the provider product is on sale, otherwise 0. The variation stays on the listing. */
    stock: number;
  }[];
}

function toView(l: ListingWithVariations, rule: PricingRule): ListingView {
  const variations = l.variations.map((v) => ({
    id: v.id,
    sellerSku: v.sellerSku,
    productCode: v.productCode,
    tier1Option: must(l.tier1Options[must(v.tier1Index, 'tier1Index')], 'tier1 option'),
    tier2Option: must(l.tier2Options[must(v.tier2Index, 'tier2Index')], 'tier2 option'),
    priceMyr: effectivePriceMyr(v.product.netPriceUsd, v.priceOverrideMyr, rule).toFixed(2),
    priceOverridden: v.priceOverrideMyr !== null,
    stock: v.product.onSale ? 1 : 0,
  }));
  return {
    id: l.id,
    channel: l.channel,
    title: l.title,
    tiers: [
      { name: l.tier1Name, options: l.tier1Options },
      { name: l.tier2Name, options: l.tier2Options },
    ],
    variationCount: variations.length,
    variations,
  };
}

@Injectable()
export class ListingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pricing: PricingService,
  ) {}

  /**
   * Runs the grouping planner at current channel prices.
   * Initial, when the channel has no active listing: on-sale products only.
   * Maintain, when it does: also keeps a product that is already on an active listing, even if it
   * is now off sale. The grid stays complete, so that SKU alone does not change the group key or
   * archive the listing. The variation stays attached at stock 0.
   */
  async plan(channel: Channel): Promise<ChannelPlan> {
    return planChannelListings(await this.plannerProducts(channel), CHANNEL_RULES[channel]);
  }

  /**
   * Writes the plan for a channel: listings upserted by group key, variations by product code.
   * SKUs the plan does not place are detached from their listing but kept, since orders reference
   * them. A live off-sale SKU stays in the plan (see plan). Idempotent: applying an unchanged plan
   * changes nothing.
   */
  async applyPlan(channel: Channel): Promise<{ listings: number; variations: number }> {
    const plan = await this.plan(channel);
    await this.prisma.$transaction(
      async (tx) => {
        const previous = new Map(
          (await tx.listingVariation.findMany({ where: { channel }, select: { productCode: true, listingId: true } })).map((v) => [
            v.productCode,
            v.listingId,
          ]),
        );
        // Detach first so moving SKUs between listings cannot collide on the
        // (listingId, tier1Index, tier2Index) unique key mid-transaction.
        await tx.listingVariation.updateMany({ where: { channel }, data: { listingId: null, tier1Index: null, tier2Index: null } });
        for (const l of plan.listings) {
          const data = {
            destinationCode: l.destination.code,
            productType: l.productType,
            title: l.title,
            tier1Name: l.tier1.name,
            tier1Options: l.tier1.options,
            tier2Name: l.tier2.name,
            tier2Options: l.tier2.options,
          };
          const listing = await tx.listing.upsert({
            where: { channel_groupKey: { channel, groupKey: l.groupKey } },
            create: { channel, groupKey: l.groupKey, status: 'ACTIVE', ...data },
            update: { ...data, status: 'ACTIVE' },
          });
          for (const v of l.variations) {
            const placement = { listingId: listing.id, sellerSku: v.sellerSku, tier1Index: v.tier1Index, tier2Index: v.tier2Index };
            // A SKU that changes listing is a new model on the platform: its old ids and push state no longer apply.
            const moved = previous.has(v.productCode) && previous.get(v.productCode) !== listing.id;
            await tx.listingVariation.upsert({
              where: { channel_productCode: { channel, productCode: v.productCode } },
              create: { channel, productCode: v.productCode, ...placement },
              update: moved ? { ...placement, externalSkuId: null, lastPushedPriceMyr: null, lastPushedAt: null } : placement,
            });
          }
        }
        await tx.listing.updateMany({
          where: { channel, groupKey: { notIn: plan.listings.map((l) => l.groupKey) } },
          data: { status: 'ARCHIVED' },
        });
      },
      { timeout: 60_000 },
    );
    return { listings: plan.listings.length, variations: plan.listings.reduce((n, l) => n + l.variations.length, 0) };
  }

  async list(channel?: Channel): Promise<ListingView[]> {
    const rule = await this.pricing.getRule();
    const listings = await this.prisma.listing.findMany({
      where: { status: 'ACTIVE', ...(channel ? { channel } : {}) },
      include: LISTING_VIEW,
      orderBy: [{ channel: 'asc' }, { groupKey: 'asc' }],
    });
    return listings.map((l) => toView(l, rule));
  }

  async get(id: string): Promise<ListingView> {
    const listing = await this.prisma.listing.findUnique({ where: { id }, include: LISTING_VIEW });
    if (!listing) throw new NotFoundException('Listing not found');
    return toView(listing, await this.pricing.getRule());
  }

  private async plannerProducts(channel: Channel): Promise<PlannerProduct[]> {
    const active = await this.prisma.listing.count({ where: { channel, status: 'ACTIVE' } });
    const mode: PlanMode = active === 0 ? 'initial' : 'maintain';
    const rule = await this.pricing.getRule();
    const products = await this.prisma.providerProduct.findMany({
      where: { OR: [{ onSale: true }, { variations: { some: { channel } } }] },
      include: {
        destination: true,
        variations: { where: { channel }, include: { listing: { select: { status: true } } } },
      },
    });
    const candidates: PlanCandidate[] = products.map((p) => ({
      onSale: p.onSale,
      placed: p.variations.some((v) => v.listing?.status === 'ACTIVE'),
      product: {
        productCode: p.productCode,
        type: p.type,
        destination: { code: p.destination.code, name: p.destination.name, countryCodes: p.destination.countryCodes },
        dataMb: p.dataMb,
        dataLabel: p.dataLabel,
        usageDays: p.usageDays,
        priceSen: effectivePriceMyr(p.netPriceUsd, p.variations[0]?.priceOverrideMyr, rule).mul(100).toNumber(),
      },
    }));
    return productsForPlan(mode, candidates);
  }
}
