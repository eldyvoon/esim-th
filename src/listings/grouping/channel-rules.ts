import type { Channel } from '../../generated/prisma/enums';
import { Decimal } from '../../common/money';

export interface ChannelListingRules {
  channel: Channel;
  /** Variation tiers per listing. The planner always builds Data × Days, so 2 is required. */
  maxTiers: number;
  /** SKUs per listing, or null for no limit. */
  maxVariations: number | null;
  /** Platform cap on highest ÷ lowest. Live price checks use this. Null means no cap. */
  maxPriceRatio: Decimal | null;
  /**
   * Ratio the planner cuts against. Set below maxPriceRatio so a small provider cost bump
   * still fits the platform cap. Null means plan at maxPriceRatio.
   */
  planPriceRatio: Decimal | null;
  /**
   * Every Data × Days combination shown must be a real SKU. Shopee builds the model list from the
   * full tier matrix, so a hole would have to be a fake, out-of-stock model. The initial plan never
   * invents one. A live listing keeps a real SKU that later goes off sale and sells it at stock 0.
   */
  requireCompleteGrid: boolean;
}

export const CHANNEL_RULES: Record<Channel, ChannelListingRules> = {
  SHOPEE: {
    channel: 'SHOPEE',
    maxTiers: 2,
    maxVariations: 50,
    maxPriceRatio: new Decimal(7),
    planPriceRatio: new Decimal('6.5'),
    requireCompleteGrid: true,
  },
  LAZADA: {
    channel: 'LAZADA',
    maxTiers: 2,
    maxVariations: 60,
    maxPriceRatio: null,
    planPriceRatio: null,
    requireCompleteGrid: true,
  },
  WEBSITE: {
    channel: 'WEBSITE',
    maxTiers: 2,
    maxVariations: null,
    maxPriceRatio: null,
    planPriceRatio: null,
    requireCompleteGrid: false,
  },
};

/** Ratio passed to the planner. The platform cap stays on maxPriceRatio for live price checks. */
export function planningPriceRatio(rules: ChannelListingRules): Decimal | null {
  return rules.planPriceRatio ?? rules.maxPriceRatio;
}

/**
 * True when maxSen/minSen is within ratio.
 * Decimal, not `ratio * min` in IEEE, so a fractional ratio does not move the boundary.
 */
export function withinPriceRatio(minSen: number, maxSen: number, ratio: Decimal): boolean {
  return new Decimal(maxSen).lte(new Decimal(minSen).mul(ratio));
}
