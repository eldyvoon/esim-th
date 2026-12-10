import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { MARKETPLACE_GATEWAYS, type MarketplaceGateways } from '../channels/channel-types';
import { JOBS, JobsService } from '../jobs/jobs.service';
import { toJsonInput } from '../common/json';
import { PrismaService } from '../prisma/prisma.service';
import { OrderIngestService } from './order-ingest.service';
import { RefundService } from './refund.service';

/** How long to wait before asking again when Shopee escrow / Lazada finance is not ready yet. */
const SETTLEMENT_RETRY_MS = 15 * 60_000;
/** 48 × 15 minutes. A later channel status starts a fresh chain. */
const MAX_SETTLEMENT_RETRIES = 48;

function nextSettlementPoll(dedupeKey: string | null): number {
  const match = /:retry:(\d+)$/.exec(dedupeKey ?? '');
  const current = match ? Number(match[1]) : 0;
  return Number.isInteger(current) && current > 0 ? current + 1 : 1;
}

/**
 * Marketplace pushes only say "order X / refund Y changed". These jobs fetch the current state
 * through the API and apply it, so a lost, duplicated or out-of-order push is harmless.
 */
@Injectable()
export class MarketplaceSyncService implements OnModuleInit {
  private readonly logger = new Logger(MarketplaceSyncService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobsService,
    private readonly ingest: OrderIngestService,
    private readonly refunds: RefundService,
    @Inject(MARKETPLACE_GATEWAYS) private readonly gateways: MarketplaceGateways,
  ) {}

  onModuleInit(): void {
    this.jobs.register(JOBS.channelFetchOrder, async ({ channel, externalOrderId }) => {
      await this.ingest.ingest(await this.gateways[channel].fetchOrder(externalOrderId));
    });
    this.jobs.register(JOBS.channelFetchRefund, async ({ channel, externalOrderId, externalRefundId }) => {
      await this.refunds.applyChannelRefund(await this.gateways[channel].fetchRefund(externalOrderId, externalRefundId));
    });
    this.jobs.register(JOBS.channelSyncSettlement, async ({ orderId }, job) => {
      const lines = await this.syncSettlement(orderId);
      if (lines !== null) return;
      const order = await this.prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { channelStatus: true } });
      const poll = nextSettlementPoll(job.dedupeKey);
      if (poll > MAX_SETTLEMENT_RETRIES) {
        this.logger.warn(`Settlement for order ${orderId} still not ready after ${MAX_SETTLEMENT_RETRIES} tries`);
        return;
      }
      await this.jobs.enqueue(this.prisma, JOBS.channelSyncSettlement, { orderId }, {
        dedupeKey: `settlement:${orderId}:${order.channelStatus}:retry:${poll}`,
        runAt: new Date(Date.now() + SETTLEMENT_RETRY_MS),
      });
    });
  }

  /**
   * Stores Shopee escrow / Lazada finance lines for an order (upserted, so re-syncing is safe).
   * Null means the platform has not settled yet; a number (including 0) means there is nothing to retry.
   */
  async syncSettlement(orderId: string): Promise<number | null> {
    const order = await this.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    if (order.channel === 'WEBSITE') return 0;
    const lines = await this.gateways[order.channel].fetchSettlement(order.externalOrderId);
    if (!lines) return null;
    await this.prisma.$transaction(
      lines.map((l) =>
        this.prisma.channelTransaction.upsert({
          where: { source_externalId: { source: l.source, externalId: l.externalId } },
          create: {
            orderId,
            source: l.source,
            externalId: l.externalId,
            type: l.type,
            amountMyr: l.amountMyr,
            occurredAt: l.occurredAt,
            raw: toJsonInput(l.raw),
          },
          update: { amountMyr: l.amountMyr, type: l.type, raw: toJsonInput(l.raw) },
        }),
      ),
    );
    return lines.length;
  }
}
