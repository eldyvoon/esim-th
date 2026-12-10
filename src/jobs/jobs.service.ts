import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import type { Job } from '../generated/prisma/client';
import { errorMessage } from '../common/assert';
import { PrismaService, Tx } from '../prisma/prisma.service';

/** A job type: its stored name and the schema its payload is parsed with when it runs. */
export interface JobDef<P> {
  readonly type: string;
  readonly schema: { parse(data: unknown): P };
}

function job<P>(type: string, schema: { parse(data: unknown): P }): JobDef<P> {
  return { type, schema };
}

const Marketplace = z.enum(['SHOPEE', 'LAZADA']);

/** Every background job. Payloads are typed when enqueued and parsed again when run (JSON column). */
export const JOBS = {
  /** Send order/create for a ProviderPurchase (retried with the same idempotencyKey). */
  providerPurchase: job('provider.purchase', z.object({ purchaseId: z.string() })),
  /** Ask the provider about a purchase whose webhook never arrived. */
  providerReconcile: job('provider.reconcile', z.object({ purchaseId: z.string() })),
  esimDeliver: job('esim.deliver', z.object({ unitId: z.string() })),
  /** Tell the marketplace the order is fulfilled (Shopee ship_order / Lazada RTS). */
  channelFulfil: job('channel.fulfil', z.object({ orderId: z.string() })),
  channelPushPrice: job('channel.push-price', z.object({ variationId: z.string() })),
  /** A marketplace push said an order changed: fetch it and ingest it. */
  channelFetchOrder: job('channel.fetch-order', z.object({ channel: Marketplace, externalOrderId: z.string() })),
  /** A marketplace push or poll said a return/refund changed: fetch it and apply it. */
  channelFetchRefund: job(
    'channel.fetch-refund',
    z.object({ channel: Marketplace, externalOrderId: z.string(), externalRefundId: z.string() }),
  ),
  /** Pull Shopee escrow / Lazada finance lines for an order. */
  channelSyncSettlement: job('channel.sync-settlement', z.object({ orderId: z.string() })),
};

/** A registered handler with its payload schema bound in, so dispatch only sees `unknown`. */
type Runner = (payload: unknown, job: Job) => Promise<void>;

const MAX_ATTEMPTS = 10;
/** A job still RUNNING after this long is assumed to belong to a dead worker and is reclaimed. */
const STALE_LOCK_MINUTES = 10;
/** Small batches: a claimed batch must finish well inside STALE_LOCK_MINUTES (calls time out at 10 s). */
const BATCH_SIZE = 10;

const ClaimedRows = z.array(z.object({ id: z.string() }));

@Injectable()
export class JobsService {
  private readonly logger = new Logger(JobsService.name);
  private readonly runners = new Map<string, Runner>();

  constructor(private readonly prisma: PrismaService) {}

  register<P>(def: JobDef<P>, handler: (payload: P, job: Job) => Promise<void>): void {
    this.runners.set(def.type, (payload, job) => handler(def.schema.parse(payload), job));
  }

  /**
   * Adds a job, normally inside the transaction that made it necessary. With a dedupeKey, a second
   * enqueue of the same key is a no-op, whatever state the first job is in.
   */
  async enqueue<P extends Record<string, string>>(
    db: Tx,
    def: JobDef<P>,
    payload: P,
    opts: { dedupeKey?: string; runAt?: Date } = {},
  ): Promise<void> {
    await db.job.createMany({
      data: [{ type: def.type, payload, dedupeKey: opts.dedupeKey ?? null, runAt: opts.runAt ?? new Date() }],
      skipDuplicates: true,
    });
  }

  /** Adds many jobs of one type in one statement, so a fan-out does not hold a transaction open per row. */
  async enqueueMany<P extends Record<string, string>>(
    db: Tx,
    def: JobDef<P>,
    payloads: readonly P[],
    opts: { runAt?: Date } = {},
  ): Promise<void> {
    if (payloads.length === 0) return;
    const runAt = opts.runAt ?? new Date();
    await db.job.createMany({
      data: payloads.map((payload) => ({ type: def.type, payload, dedupeKey: null, runAt })),
      skipDuplicates: true,
    });
  }

  /** Claims due jobs (and jobs whose worker died) with SKIP LOCKED so several workers can share the table. */
  private async claim(limit: number): Promise<Job[]> {
    const rows = ClaimedRows.parse(
      await this.prisma.$queryRaw`
        UPDATE "Job" SET status = 'RUNNING', "lockedAt" = now(), attempts = attempts + 1, "updatedAt" = now()
        WHERE id IN (
          SELECT id FROM "Job"
          WHERE status IN ('PENDING', 'RUNNING')
            AND ((status = 'PENDING' AND "runAt" <= now())
              OR (status = 'RUNNING' AND "lockedAt" < now() - make_interval(mins => ${STALE_LOCK_MINUTES})))
          ORDER BY "runAt"
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )
        RETURNING id`,
    );
    if (rows.length === 0) return [];
    return this.prisma.job.findMany({ where: { id: { in: rows.map((r) => r.id) } }, orderBy: { runAt: 'asc' } });
  }

  /** Runs one batch of due jobs. Returns how many were claimed. */
  async runDue(limit = BATCH_SIZE): Promise<number> {
    const jobs = await this.claim(limit);
    for (const j of jobs) await this.run(j);
    return jobs.length;
  }

  /** Runs due jobs until none are left (jobs may enqueue more). Used by tests and scripts. */
  async drain(maxRounds = 200): Promise<void> {
    for (let i = 0; i < maxRounds; i++) if ((await this.runDue()) === 0) return;
    throw new Error('Job queue did not drain');
  }

  /** Jobs that gave up after MAX_ATTEMPTS, for an operator to inspect and retry. */
  async listFailed(): Promise<Job[]> {
    return this.prisma.job.findMany({ where: { status: 'FAILED' }, orderBy: { updatedAt: 'desc' }, take: 100 });
  }

  /** Puts a FAILED job back in the queue with a fresh attempt budget. */
  async retry(jobId: string): Promise<Job> {
    const reset = await this.prisma.job.updateMany({
      where: { id: jobId, status: 'FAILED' },
      data: { status: 'PENDING', attempts: 0, runAt: new Date(), lastError: null },
    });
    if (reset.count === 0) throw new NotFoundException('No FAILED job with this id');
    return this.prisma.job.findUniqueOrThrow({ where: { id: jobId } });
  }

  /** Deletes finished jobs older than `olderThanDays` so the outbox table does not grow forever. */
  async purgeFinished(olderThanDays: number): Promise<{ deleted: number }> {
    if (!(Number.isInteger(olderThanDays) && olderThanDays >= 1)) {
      throw new BadRequestException('olderThanDays must be an integer ≥ 1');
    }
    const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60_000);
    const deleted = await this.prisma.job.deleteMany({
      where: { status: { in: ['DONE', 'FAILED'] }, updatedAt: { lt: cutoff } },
    });
    return { deleted: deleted.count };
  }

  private async run(j: Job): Promise<void> {
    try {
      const runner = this.runners.get(j.type);
      if (!runner) throw new Error(`No handler registered for job type ${j.type}`);
      await runner(j.payload, j);
      await this.prisma.job.update({ where: { id: j.id }, data: { status: 'DONE', lockedAt: null, lastError: null } });
    } catch (error) {
      const message = errorMessage(error);
      const failed = j.attempts >= MAX_ATTEMPTS;
      const backoffSeconds = Math.min(2 ** j.attempts * 5, 3600);
      this.logger.warn(`Job ${j.type} ${j.id} attempt ${j.attempts} failed: ${message}`);
      await this.prisma.job.update({
        where: { id: j.id },
        data: {
          status: failed ? 'FAILED' : 'PENDING',
          lockedAt: null,
          lastError: message,
          runAt: new Date(Date.now() + backoffSeconds * 1000),
        },
      });
    }
  }
}
