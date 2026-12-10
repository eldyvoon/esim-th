import { randomUUID } from 'node:crypto';
import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';
import type { Channel } from '../generated/prisma/enums';
import type { IncomingOrder } from '../channels/channel-types';
import { must } from '../common/assert';
import { toJsonInput } from '../common/json';
import { money, sum } from '../common/money';
import { JOBS, JobsService } from '../jobs/jobs.service';
import { PricingService } from '../pricing/pricing.service';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { RefundService } from './refund.service';

const CHANNEL_PREFIX: Record<Channel, string> = { WEBSITE: 'WEB', SHOPEE: 'SHP', LAZADA: 'LZD' };

/** Our order number sent to the provider (≤ 100 chars), unique per purchase attempt. */
export function providerChannelOrderNo(channel: Channel, externalOrderId: string, unitId: string, attempt: number): string {
  return `${CHANNEL_PREFIX[channel]}-${externalOrderId.slice(0, 40)}-${unitId}-${attempt}`;
}

@Injectable()
export class OrderIngestService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobsService,
    private readonly pricing: PricingService,
    private readonly refunds: RefundService,
  ) {}

  /**
   * Records an order from any channel and, once it is paid, creates one EsimUnit per unit bought
   * plus its first provider purchase. Safe to call any number of times with the same order:
   * (channel, externalOrderId), (orderItemId, unitIndex) and (unitId, attempt) are unique keys,
   * so a replay or a concurrent duplicate can never create a second unit or purchase.
   */
  async ingest(incoming: IncomingOrder): Promise<{ orderId: string; created: boolean }> {
    let result: { orderId: string; created: boolean };
    try {
      result = await this.ingestOnce(incoming);
    } catch (error) {
      // A concurrent ingest of the same order won the race on a unique key; re-read its result.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        result = await this.ingestOnce(incoming);
      } else {
        throw error;
      }
    }
    if (incoming.cancelled) await this.refunds.cancelOrder(result.orderId, `Cancelled on ${incoming.channel} (${incoming.channelStatus})`);
    if (incoming.channel !== 'WEBSITE') {
      await this.jobs.enqueue(this.prisma, JOBS.channelSyncSettlement, { orderId: result.orderId }, {
        dedupeKey: `settlement:${result.orderId}:${incoming.channelStatus}`,
      });
    }
    return result;
  }

  private async ingestOnce(incoming: IncomingOrder): Promise<{ orderId: string; created: boolean }> {
    return this.prisma.$transaction(async (tx) => {
      const key = { channel: incoming.channel, externalOrderId: incoming.externalOrderId };
      const existing = await tx.order.findUnique({ where: { channel_externalOrderId: key } });
      let orderId: string;
      if (existing) {
        orderId = existing.id;
        await tx.order.update({
          where: { id: orderId },
          data: { channelStatus: incoming.channelStatus, raw: toJsonInput(incoming.raw) },
        });
        for (const item of incoming.items) {
          if (!item.cancelled) continue;
          await tx.orderItem.updateMany({
            where: { orderId, externalLineId: item.externalLineId, cancelledAt: null },
            data: { cancelledAt: incoming.placedAt },
          });
        }
      } else {
        orderId = (await this.createOrder(tx, incoming)).id;
      }
      if (incoming.payment) await this.recordWebsitePayment(tx, orderId, incoming);
      if (incoming.fulfillable && !incoming.cancelled) {
        await this.startFulfilment(tx, orderId);
      }
      return { orderId, created: !existing };
    });
  }

  private async createOrder(tx: Tx, incoming: IncomingOrder) {
    const skus = [...new Set(incoming.items.map((i) => i.sellerSku))];
    const variations = await tx.listingVariation.findMany({
      where: { channel: incoming.channel, sellerSku: { in: skus } },
    });
    // A seller SKU is unique among placed SKUs only; a detached one can share it. Prefer the placed one,
    // but still accept a marketplace order for a SKU delisted after the buyer paid.
    const bySku = new Map<string, (typeof variations)[number]>();
    for (const v of variations) {
      const current = bySku.get(v.sellerSku);
      if (!current || (current.listingId === null && v.listingId !== null)) bySku.set(v.sellerSku, v);
    }
    const unknown = skus.filter((s) => !bySku.has(s));
    if (unknown.length > 0) throw new BadRequestException(`Unknown ${incoming.channel} SKU(s): ${unknown.join(', ')}`);

    const live = incoming.items.filter((i) => !i.cancelled);
    return tx.order.create({
      data: {
        channel: incoming.channel,
        externalOrderId: incoming.externalOrderId,
        channelStatus: incoming.channelStatus,
        buyerName: incoming.buyerName ?? null,
        buyerEmail: incoming.buyerEmail ?? null,
        grossAmountMyr: money(sum(live.map((i) => money(i.unitPriceMyr).mul(i.quantity)))),
        placedAt: incoming.placedAt,
        raw: toJsonInput(incoming.raw),
        items: {
          create: incoming.items.map((i) => {
            const v = must(bySku.get(i.sellerSku), `variation for ${i.sellerSku}`);
            return {
              externalLineId: i.externalLineId,
              variationId: v.id,
              productCode: v.productCode,
              quantity: i.quantity,
              unitPriceMyr: money(i.unitPriceMyr),
              cancelledAt: i.cancelled ? incoming.placedAt : null,
            };
          }),
        },
      },
    });
  }

  /** SALE/FEE keyed on the order id so a replay with a new payment reference cannot double-count. */
  private async recordWebsitePayment(tx: Tx, orderId: string, incoming: IncomingOrder): Promise<void> {
    const payment = incoming.payment;
    if (!payment) return;
    await tx.channelTransaction.createMany({
      data: [
        {
          orderId,
          source: 'WEBSITE_PAYMENT',
          externalId: `sale:${orderId}`,
          type: 'SALE',
          amountMyr: money(payment.amountMyr),
          occurredAt: incoming.placedAt,
        },
        ...(money(payment.feeMyr).gt(0)
          ? [
              {
                orderId,
                source: 'WEBSITE_PAYMENT' as const,
                externalId: `fee:${orderId}`,
                type: 'PAYMENT_FEE',
                amountMyr: money(payment.feeMyr).neg(),
                occurredAt: incoming.placedAt,
              },
            ]
          : []),
      ],
      skipDuplicates: true,
    });
  }

  private async startFulfilment(tx: Tx, orderId: string): Promise<void> {
    const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
    for (const item of order.items) {
      if (item.cancelledAt) continue;
      await tx.esimUnit.createMany({
        data: Array.from({ length: item.quantity }, (_, unitIndex) => ({ orderItemId: item.id, unitIndex })),
        skipDuplicates: true,
      });
    }
    const units = await tx.esimUnit.findMany({
      where: { orderItem: { orderId }, status: 'PENDING', purchases: { none: {} } },
      include: { orderItem: { include: { variation: { include: { product: true } } } } },
    });
    if (units.length === 0) return;
    const { usdToMyr } = await this.pricing.getRule(tx);
    for (const unit of units) {
      const purchase = await tx.providerPurchase.create({
        data: {
          unitId: unit.id,
          attempt: 1,
          idempotencyKey: randomUUID(),
          channelOrderNo: providerChannelOrderNo(order.channel, order.externalOrderId, unit.id, 1),
          productCode: unit.orderItem.productCode,
          costUsd: unit.orderItem.variation.product.netPriceUsd,
          usdToMyr,
        },
      });
      await this.jobs.enqueue(tx, JOBS.providerPurchase, { purchaseId: purchase.id }, { dedupeKey: `purchase:${purchase.id}` });
    }
  }
}
