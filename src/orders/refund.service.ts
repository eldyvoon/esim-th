import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type EsimUnit, type Refund } from '../generated/prisma/client';
import type { RefundSource, UsageAtRefund } from '../generated/prisma/enums';
import type { IncomingRefund } from '../channels/channel-types';
import { errorMessage, must } from '../common/assert';
import { Decimal, DecimalInput, money, sum, ZERO } from '../common/money';
import { JobsService } from '../jobs/jobs.service';
import { PricingService } from '../pricing/pricing.service';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { PROVIDER_API, type ProviderApi } from '../provider/provider-api';
import { enqueueFulfilmentIfDone } from './fulfilment-complete';

/**
 * Order statuses that are not evidence the buyer used the plan.
 * ABANDON is a provider cancellation, not usage.
 */
const UNUSED_ORDER_STATUSES = new Set(['NOTACTIVE', 'ABANDON']);

/**
 * Profile values that are not evidence of download or install.
 * The column holds two vocabularies: TitleCase from eventType=4 (Released, Error, ...) and
 * lowercase from order/orders profileStatus (nodownload, failed, downloadfail, …).
 */
const UNUSED_PROFILE_STATES = new Set([
  'Released',
  'Error',
  'Unavailable',
  'ungenerated',
  'nodownload',
  'failed',
  'downloadfail',
  'unavailable',
]);

/** eventType=4 states. order/orders profileStatus must not overwrite one of these. */
const PROFILE_EVENT_STATES = new Set(['Released', 'Downloaded', 'Installed', 'Enabled', 'Disabled', 'Deleted', 'Error', 'Unavailable']);

export function usageOf(unit: Pick<EsimUnit, 'iccid' | 'providerOrderStatus' | 'profileState'>): UsageAtRefund {
  if (!unit.iccid) return 'NOT_ISSUED';
  const orderUnused = unit.providerOrderStatus === null || UNUSED_ORDER_STATUSES.has(unit.providerOrderStatus);
  const profileUnused = unit.profileState === null || UNUSED_PROFILE_STATES.has(unit.profileState);
  return orderUnused && profileUnused ? 'UNUSED' : 'USED';
}

const USAGE_ORDER: Record<UsageAtRefund, number> = { NOT_ISSUED: 0, UNUSED: 1, USED: 2 };

/** Splits a total across units in proportion to their prices; the last unit absorbs rounding. */
export function allocate(total: DecimalInput, weights: Decimal[]): Decimal[] {
  const t = money(total);
  const w = sum(weights);
  if (weights.length === 0) return [];
  if (w.isZero()) return weights.map((_, i) => (i === weights.length - 1 ? t : ZERO));
  const shares = weights.slice(0, -1).map((x) => money(t.mul(x).div(w)));
  return [...shares, t.sub(sum(shares))];
}

interface LineInput {
  unitId: string;
  buyerRefundMyr?: DecimalInput;
}

@Injectable()
export class RefundService {
  private readonly logger = new Logger(RefundService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly pricing: PricingService,
    private readonly jobs: JobsService,
    @Inject(PROVIDER_API) private readonly provider: ProviderApi,
  ) {}

  /** Website: the buyer asks to refund some of their eSIMs. An admin approves it with the amounts. */
  async requestWebsiteRefund(
    externalOrderId: string,
    input: { requestId: string; unitIds: string[]; reason?: string },
  ): Promise<Refund> {
    const order = await this.prisma.order.findUnique({
      where: { channel_externalOrderId: { channel: 'WEBSITE', externalOrderId } },
      include: { items: { include: { units: true } } },
    });
    if (!order) throw new NotFoundException('Order not found');
    const existing = await this.prisma.refund.findUnique({
      where: { orderId_externalRefundId: { orderId: order.id, externalRefundId: input.requestId } },
    });
    if (existing) return existing;

    const units = order.items.flatMap((i) => i.units);
    const requested = [...new Set(input.unitIds)];
    for (const id of requested) {
      const unit = units.find((u) => u.id === id);
      if (!unit) throw new BadRequestException(`Unit ${id} is not part of order ${externalOrderId}`);
      if (unit.status === 'REFUNDED') throw new ConflictException(`Unit ${id} is already refunded`);
    }
    await this.refreshUsage(requested);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const refund = await tx.refund.create({
          data: { orderId: order.id, source: 'BUYER', externalRefundId: input.requestId, reason: input.reason ?? null, buyerRefundMyr: 0 },
        });
        await this.writeLines(tx, refund.id, requested.map((unitId) => ({ unitId })));
        return refund;
      });
    } catch (error) {
      // The same requestId posted concurrently: the other request created it.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        return this.prisma.refund.findUniqueOrThrow({
          where: { orderId_externalRefundId: { orderId: order.id, externalRefundId: input.requestId } },
        });
      }
      throw error;
    }
  }

  /**
   * Approves a requested refund: units become REFUNDED (never delivered or shown again) and the
   * buyer amounts are fixed. Unused or never-issued eSIMs default to a full refund of their price;
   * for a used eSIM the admin must say how much the buyer gets back.
   */
  async approve(refundId: string, amounts: LineInput[] = []): Promise<Refund> {
    const refund = await this.prisma.refund.findUnique({ where: { id: refundId }, include: { lines: true } });
    if (!refund) throw new NotFoundException('Refund not found');
    if (refund.status === 'APPROVED') return refund;
    if (refund.status === 'REJECTED') throw new ConflictException('Refund was rejected');
    await this.refreshUsage(refund.lines.map((l) => l.unitId));
    const overrides = new Map(amounts.map((a) => [a.unitId, a.buyerRefundMyr]));
    return this.prisma.$transaction((tx) =>
      this.approveTx(tx, refund, refund.lines.map((l) => ({ unitId: l.unitId, buyerRefundMyr: overrides.get(l.unitId) }))),
    );
  }

  async reject(refundId: string): Promise<Refund> {
    const updated = await this.prisma.refund.updateMany({
      where: { id: refundId, status: 'REQUESTED' },
      data: { status: 'REJECTED', decidedAt: new Date() },
    });
    if (updated.count === 0) throw new ConflictException('Only a REQUESTED refund can be rejected');
    return this.prisma.refund.findUniqueOrThrow({ where: { id: refundId } });
  }

  /**
   * Whole-order cancellation on a marketplace (e.g. Shopee CANCELLED): the platform refunds the
   * buyer in full, so every not-yet-refunded unit is refunded at its price, used or not.
   */
  async cancelOrder(orderId: string, reason: string): Promise<void> {
    const units = await this.prisma.esimUnit.findMany({
      where: { orderItem: { orderId }, status: { not: 'REFUNDED' } },
      select: { id: true, orderItem: { select: { unitPriceMyr: true } } },
    });
    if (units.length === 0) return;
    await this.refreshUsage(units.map((u) => u.id));
    await this.prisma.$transaction(async (tx) => {
      const refund = await this.upsertRefund(tx, orderId, 'CHANNEL', 'cancel', reason);
      if (refund.status !== 'REQUESTED') return;
      await this.approveTx(tx, refund, units.map((u) => ({ unitId: u.id, buyerRefundMyr: u.orderItem.unitPriceMyr })));
    });
  }

  /**
   * Shopee return / Lazada reverse order. The platform decides what the buyer gets back; we pick
   * which units it covers (not yet issued first, then unused, then used) and split the amount.
   */
  async applyChannelRefund(incoming: IncomingRefund): Promise<void> {
    const order = await this.prisma.order.findUnique({
      where: { channel_externalOrderId: { channel: incoming.channel, externalOrderId: incoming.externalOrderId } },
      include: { items: { include: { units: true } } },
    });
    if (!order) throw new Error(`${incoming.channel} order ${incoming.externalOrderId} not ingested yet`);

    const existing = await this.prisma.refund.findUnique({
      where: { orderId_externalRefundId: { orderId: order.id, externalRefundId: incoming.externalRefundId } },
      include: { lines: true },
    });
    if (existing && existing.status !== 'REQUESTED') return;
    if (incoming.status === 'REJECTED') {
      if (existing) await this.reject(existing.id);
      return;
    }

    // Refresh every candidate on the affected lines before picking, so stale DB usage cannot refund
    // a used eSIM when an unused sibling exists.
    const linesWanted =
      incoming.items.length > 0 ? incoming.items.map((i) => i.externalLineId) : order.items.map((i) => i.externalLineId);
    const candidates = order.items
      .filter((i) => linesWanted.includes(i.externalLineId))
      .flatMap((i) => i.units.filter((u) => u.status !== 'REFUNDED').map((u) => u.id));
    await this.refreshUsage(candidates);

    const fresh = await this.prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      include: { items: { include: { units: true } } },
    });
    const unitIds = existing?.lines.length ? existing.lines.map((l) => l.unitId) : this.pickUnits(fresh.items, incoming.items);
    // Lazada also sends a reverse order for a cancellation the order push already refunded.
    if (unitIds.length === 0) return;
    await this.prisma.$transaction(async (tx) => {
      const refund = await this.upsertRefund(tx, order.id, 'CHANNEL', incoming.externalRefundId, incoming.reason ?? null);
      if (incoming.status === 'REQUESTED') {
        await this.writeLines(tx, refund.id, unitIds.map((unitId) => ({ unitId })));
        return;
      }
      const priceOf = new Map(fresh.items.flatMap((i) => i.units.map((u) => [u.id, i.unitPriceMyr] as const)));
      const shares = allocate(incoming.buyerRefundMyr, unitIds.map((id) => must(priceOf.get(id), `price of unit ${id}`)));
      await this.approveTx(tx, refund, unitIds.map((unitId, i) => ({ unitId, buyerRefundMyr: must(shares[i], `share ${i}`) })));
    });
  }

  /** Admin records what the provider credited back for a refunded eSIM (0 allowed). */
  async recordProviderCredit(lineId: string, amountUsd: string, note?: string) {
    const line = await this.prisma.refundLine.findUnique({
      where: { id: lineId },
      include: { refund: true, unit: { include: { purchases: { where: { status: 'ISSUED' } } } } },
    });
    if (!line || line.refund.status !== 'APPROVED') throw new NotFoundException('Approved refund line not found');
    if (line.providerCreditStatus === 'NOT_APPLICABLE') throw new BadRequestException('No eSIM was bought for this unit');
    const credit = money(amountUsd);
    const cost = sum(line.unit.purchases.map((p) => p.costUsd));
    if (credit.isNegative() || credit.gt(cost)) throw new BadRequestException(`Credit must be between 0 and the cost (${cost.toFixed(2)} USD)`);
    const { usdToMyr } = await this.pricing.getRule();
    return this.prisma.refundLine.update({
      where: { id: lineId },
      data: {
        providerCreditStatus: 'RECORDED',
        providerCreditUsd: credit,
        providerCreditUsdToMyr: usdToMyr,
        providerCreditNote: note ?? null,
        providerCreditRecordedAt: new Date(),
      },
    });
  }

  private async upsertRefund(tx: Tx, orderId: string, source: RefundSource, externalRefundId: string, reason: string | null) {
    return tx.refund.upsert({
      where: { orderId_externalRefundId: { orderId, externalRefundId } },
      create: { orderId, source, externalRefundId, reason, buyerRefundMyr: 0 },
      update: {},
    });
  }

  /** Writes (or rewrites) lines of a REQUESTED refund with their current usage. */
  private async writeLines(tx: Tx, refundId: string, lines: LineInput[]): Promise<void> {
    const units = await tx.esimUnit.findMany({ where: { id: { in: lines.map((l) => l.unitId) } } });
    for (const unit of units) {
      const usage = usageOf(unit);
      await tx.refundLine.upsert({
        where: { refundId_unitId: { refundId, unitId: unit.id } },
        create: {
          refundId,
          unitId: unit.id,
          buyerRefundMyr: 0,
          usageAtRefund: usage,
          providerCreditStatus: usage === 'NOT_ISSUED' ? 'NOT_APPLICABLE' : 'PENDING',
        },
        update: { usageAtRefund: usage, providerCreditStatus: usage === 'NOT_ISSUED' ? 'NOT_APPLICABLE' : 'PENDING' },
      });
    }
  }

  private async approveTx(tx: Tx, refund: Refund, lines: LineInput[]): Promise<Refund> {
    // Lock the refund so a concurrent approve or reject decides first and this one sees the result.
    await tx.$queryRaw`SELECT id FROM "Refund" WHERE id = ${refund.id} FOR UPDATE`;
    const current = await tx.refund.findUniqueOrThrow({ where: { id: refund.id } });
    if (current.status === 'APPROVED') return current;
    if (current.status === 'REJECTED') throw new ConflictException('Refund was rejected');
    const ids = lines.map((l) => l.unitId);
    // Lock in id order so two refunds that name the same units cannot deadlock.
    await tx.$queryRaw`SELECT id FROM "EsimUnit" WHERE id = ANY(${ids}) ORDER BY id FOR UPDATE`;
    const units = await tx.esimUnit.findMany({ where: { id: { in: ids } }, include: { orderItem: true } });

    const amounts: Decimal[] = [];
    for (const line of lines) {
      const unit = units.find((u) => u.id === line.unitId);
      if (!unit) throw new NotFoundException(`Unit ${line.unitId} not found`);
      if (unit.status === 'REFUNDED') throw new ConflictException(`Unit ${unit.id} is already refunded`);
      const usage = usageOf(unit);
      const price = unit.orderItem.unitPriceMyr;
      if (line.buyerRefundMyr === undefined && usage === 'USED')
        throw new BadRequestException(`Unit ${unit.id} has been used: give buyerRefundMyr explicitly`);
      const amount = money(line.buyerRefundMyr ?? price);
      if (amount.isNegative() || amount.gt(price))
        throw new BadRequestException(`Refund for unit ${unit.id} must be between 0 and ${price.toFixed(2)} MYR`);

      await tx.esimUnit.update({ where: { id: unit.id }, data: { status: 'REFUNDED' } });
      await tx.refundLine.upsert({
        where: { refundId_unitId: { refundId: refund.id, unitId: unit.id } },
        create: {
          refundId: refund.id,
          unitId: unit.id,
          buyerRefundMyr: amount,
          usageAtRefund: usage,
          providerCreditStatus: usage === 'NOT_ISSUED' ? 'NOT_APPLICABLE' : 'PENDING',
        },
        update: {
          buyerRefundMyr: amount,
          usageAtRefund: usage,
          providerCreditStatus: usage === 'NOT_ISSUED' ? 'NOT_APPLICABLE' : 'PENDING',
        },
      });
      amounts.push(amount);
    }

    await enqueueFulfilmentIfDone(tx, this.jobs, refund.orderId);
    const total = money(sum(amounts));
    const approved = await tx.refund.update({
      where: { id: refund.id },
      data: { status: 'APPROVED', buyerRefundMyr: total, decidedAt: new Date() },
      include: { order: true },
    });
    if (approved.order.channel === 'WEBSITE' && total.gt(0)) {
      await tx.channelTransaction.upsert({
        where: { source_externalId: { source: 'WEBSITE_PAYMENT', externalId: `refund:${refund.id}` } },
        create: {
          orderId: refund.orderId,
          source: 'WEBSITE_PAYMENT',
          externalId: `refund:${refund.id}`,
          type: 'REFUND',
          amountMyr: total.neg(),
          occurredAt: new Date(),
        },
        update: {},
      });
    }
    return approved;
  }

  private pickUnits(
    items: { externalLineId: string; units: EsimUnit[] }[],
    requested: { externalLineId: string; quantity: number }[],
  ): string[] {
    const wanted = requested.length > 0 ? requested : items.map((i) => ({ externalLineId: i.externalLineId, quantity: i.units.length }));
    return wanted.flatMap((w) => {
      const item = items.find((i) => i.externalLineId === w.externalLineId);
      if (!item) throw new Error(`Refund references unknown line ${w.externalLineId}`);
      const candidates = item.units
        .filter((u) => u.status !== 'REFUNDED')
        .sort((a, b) => USAGE_ORDER[usageOf(a)] - USAGE_ORDER[usageOf(b)] || b.unitIndex - a.unitIndex);
      if (candidates.length < w.quantity)
        this.logger.warn(`Line ${w.externalLineId}: ${w.quantity} to refund but only ${candidates.length} not yet refunded`);
      return candidates.slice(0, w.quantity).map((u) => u.id);
    });
  }

  /** Best effort: pull the latest provider status so the used/unused decision is current. */
  private async refreshUsage(unitIds: string[]): Promise<void> {
    const units = await this.prisma.esimUnit.findMany({ where: { id: { in: unitIds }, providerOrderNo: { not: null } } });
    for (const unit of units) {
      const orderNo = unit.providerOrderNo;
      if (!orderNo) continue;
      try {
        const [info] = await this.provider.findOrders({ orderNo });
        if (!info) continue;
        const keepProfileEvent = unit.profileState !== null && PROFILE_EVENT_STATES.has(unit.profileState);
        await this.prisma.esimUnit.update({
          where: { id: unit.id },
          data: {
            providerOrderStatus: info.orderStatus,
            providerStatusAt: new Date(),
            ...(info.profileStatus && !keepProfileEvent ? { profileState: info.profileStatus, profileStateAt: new Date() } : {}),
          },
        });
      } catch (error) {
        this.logger.warn(`Could not refresh provider status of ${unit.id}: ${errorMessage(error)}`);
      }
    }
  }
}
