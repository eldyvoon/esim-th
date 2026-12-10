import { Inject, Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { z } from 'zod';
import { errorMessage } from '../common/assert';
import { AppConfig } from '../config/app-config';
import { JOBS, JobsService } from '../jobs/jobs.service';
import { PrismaService } from '../prisma/prisma.service';
import { MARKETPLACE_GATEWAYS, type MarketplaceGateways } from './channel-types';

const POLL_MS = 10 * 60_000;
/** Overlapping window: no cursor to store, and the job dedupe key drops what was already fetched. */
const WINDOW_MS = 24 * 3600_000;

/** Stable int key for pg_try_advisory_lock so only one replica polls Shopee/Lazada. */
const POLLER_LOCK_KEY = 0x6573_696d; // 'esim'

/** Polls refunds the platforms do not push (Shopee returns) and queues a fetch per change. */
@Injectable()
export class MarketplacePoller implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(MarketplacePoller.name);
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobsService,
    private readonly config: AppConfig,
    @Inject(MARKETPLACE_GATEWAYS) private readonly gateways: MarketplaceGateways,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.env.JOBS_WORKER) return;
    this.timer = setInterval(() => {
      void this.pollRefunds();
    }, POLL_MS);
  }

  onApplicationShutdown(): void {
    clearInterval(this.timer);
  }

  /** One poll of every platform; a failing platform is logged and does not stop the others. */
  async pollRefunds(now = new Date()): Promise<void> {
    const locked = z
      .array(z.object({ ok: z.boolean() }))
      .parse(await this.prisma.$queryRaw`SELECT pg_try_advisory_lock(${POLLER_LOCK_KEY}) AS ok`);
    if (!locked[0]?.ok) return;
    try {
      for (const gateway of Object.values(this.gateways)) {
        let refs;
        try {
          refs = await gateway.listUpdatedRefunds(new Date(now.getTime() - WINDOW_MS));
        } catch (error) {
          this.logger.error(`${gateway.channel} refund poll failed: ${errorMessage(error)}`);
          continue;
        }
        for (const r of refs) {
          await this.jobs.enqueue(
            this.prisma,
            JOBS.channelFetchRefund,
            { channel: gateway.channel, externalOrderId: r.externalOrderId, externalRefundId: r.externalRefundId },
            { dedupeKey: `${gateway.channel}:refund:${r.externalRefundId}:${r.updatedAt}` },
          );
        }
      }
    } finally {
      await this.prisma.$queryRaw`SELECT pg_advisory_unlock(${POLLER_LOCK_KEY})`;
    }
  }
}
