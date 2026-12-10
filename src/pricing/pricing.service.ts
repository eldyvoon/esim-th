import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Channel } from '../generated/prisma/enums';
import { MARKETPLACE_GATEWAYS, type MarketplaceGateways } from '../channels/channel-types';
import { Decimal, money } from '../common/money';
import { JOBS, JobsService } from '../jobs/jobs.service';
import { CHANNEL_RULES } from '../listings/grouping/channel-rules';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { effectivePriceMyr, PricingRule } from './pricing-rule';

export type PricingConfigRow = PricingRule & { markup: Decimal; usdToMyr: Decimal };

interface PricedSku {
  id: string;
  priceOverrideMyr: Decimal | null;
  product: { netPriceUsd: Decimal };
}

/** PricingConfig columns: markup Decimal(8, 4), usdToMyr Decimal(12, 6). */
function fitsPriceInput(raw: string, precision: number, scale: number): boolean {
  try {
    const value = new Decimal(raw);
    if (!value.isFinite() || !value.gt(0)) return false;
    if (value.gte(new Decimal(10).pow(precision - scale))) return false;
    return value.toDecimalPlaces(scale).gt(0);
  } catch {
    return false;
  }
}

/**
 * Null if the listing's prices fit the channel's price-range rule, otherwise the reason.
 * `override` replaces one SKU's admin price to test a change before saving it.
 */
function priceRangeViolation(
  channel: Channel,
  skus: PricedSku[],
  rule: PricingRule,
  override?: { variationId: string; priceMyr: Decimal | null },
): string | null {
  const maxRatio = CHANNEL_RULES[channel].maxPriceRatio;
  if (maxRatio === null || skus.length === 0) return null;
  const prices = skus.map((v) =>
    effectivePriceMyr(v.product.netPriceUsd, v.id === override?.variationId ? override.priceMyr : v.priceOverrideMyr, rule),
  );
  const [min, max] = [Decimal.min(...prices), Decimal.max(...prices)];
  if (max.lte(min.mul(maxRatio))) return null;
  return `listing price range ${min.toFixed(2)}–${max.toFixed(2)} MYR is ${max.div(min).toFixed(2)}×; ${channel} allows ${String(maxRatio)}×`;
}

@Injectable()
export class PricingService implements OnModuleInit {
  private readonly logger = new Logger(PricingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobsService,
    @Inject(MARKETPLACE_GATEWAYS) private readonly gateways: MarketplaceGateways,
  ) {}

  onModuleInit(): void {
    this.jobs.register(JOBS.channelPushPrice, ({ variationId }) => this.pushPrice(variationId));
  }

  async getRule(db: Tx = this.prisma): Promise<PricingConfigRow> {
    const config = await db.pricingConfig.findUnique({ where: { id: 'default' } });
    if (!config) throw new Error('PricingConfig row missing: run the seed');
    return config;
  }

  /** Changes the default rule; every marketplace SKU still on the default price gets re-pushed. */
  async updateRule(markup: string, usdToMyr: string): Promise<void> {
    if (!fitsPriceInput(markup, 8, 4) || !fitsPriceInput(usdToMyr, 12, 6)) {
      throw new BadRequestException('markup and usdToMyr must be > 0 and fit the stored precision');
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.pricingConfig.upsert({
        where: { id: 'default' },
        create: { id: 'default', markup, usdToMyr },
        update: { markup, usdToMyr },
      });
      const affected = await tx.listingVariation.findMany({
        where: { channel: { not: 'WEBSITE' }, priceOverrideMyr: null, listingId: { not: null } },
        select: { id: true },
      });
      await this.jobs.enqueueMany(
        tx,
        JOBS.channelPushPrice,
        affected.map((v) => ({ variationId: v.id })),
      );
    });
  }

  /**
   * Sets (or clears, with null) the admin price of one SKU on its channel. Rejected when it would
   * break the channel's price-range rule for the listing (Shopee: highest ≤ 7 × lowest).
   */
  async setVariationPrice(variationId: string, priceMyr: string | null): Promise<{ priceMyr: string }> {
    if (priceMyr !== null && !(Number(priceMyr) > 0)) throw new BadRequestException('priceMyr must be > 0');
    return this.prisma.$transaction(async (tx) => {
      const placement = await tx.listingVariation.findUnique({ where: { id: variationId }, select: { listingId: true } });
      if (!placement) throw new NotFoundException('Variation not found');
      // Lock the listing before reading its prices: concurrent overrides in one listing are checked one
      // after the other, each against the prices the previous one committed.
      if (placement.listingId) await tx.$queryRaw`SELECT id FROM "Listing" WHERE id = ${placement.listingId} FOR UPDATE`;
      const variation = await tx.listingVariation.findUniqueOrThrow({
        where: { id: variationId },
        include: { product: true, listing: { include: { variations: { include: { product: true } } } } },
      });
      const rule = await this.getRule(tx);
      const override = priceMyr === null ? null : money(priceMyr);

      const siblings = variation.listing?.variations ?? [variation];
      const violation = priceRangeViolation(variation.channel, siblings, rule, { variationId, priceMyr: override });
      if (violation) throw new UnprocessableEntityException(`Price refused: ${violation}`);

      await tx.listingVariation.update({ where: { id: variationId }, data: { priceOverrideMyr: override } });
      if (variation.channel !== 'WEBSITE') await this.jobs.enqueue(tx, JOBS.channelPushPrice, { variationId });
      return { priceMyr: effectivePriceMyr(variation.product.netPriceUsd, override, rule).toFixed(2) };
    });
  }

  /**
   * Job: sends the current effective price to Shopee/Lazada. Idempotent: skips if already pushed.
   * Refuses (and fails the job, visible in /admin/jobs/failed) if a rule or cost change has pushed
   * the listing past the channel's price range: the platform would reject it, and it needs a re-plan.
   */
  private async pushPrice(variationId: string): Promise<void> {
    const v = await this.prisma.listingVariation.findUnique({
      where: { id: variationId },
      include: { product: true, listing: { include: { variations: { include: { product: true } } } } },
    });
    if (!v || v.channel === 'WEBSITE' || !v.listing) return;
    const { listing, externalSkuId } = v;
    if (!listing.externalItemId || !externalSkuId) {
      this.logger.log(`${v.sellerSku} on ${v.channel} is not published yet; price will be sent on publish`);
      return;
    }
    const rule = await this.getRule();
    const violation = priceRangeViolation(v.channel, listing.variations, rule);
    if (violation) throw new Error(`Not pushing ${v.sellerSku}: ${violation}. Re-plan the listing or override prices.`);

    const price = effectivePriceMyr(v.product.netPriceUsd, v.priceOverrideMyr, rule);
    if (v.lastPushedPriceMyr?.eq(price)) return;
    await this.gateways[v.channel].updatePrice(
      { externalItemId: listing.externalItemId, externalSkuId, sellerSku: v.sellerSku },
      price.toFixed(2),
    );
    await this.prisma.listingVariation.update({
      where: { id: variationId },
      data: { lastPushedPriceMyr: price, lastPushedAt: new Date() },
    });
  }
}
