import { Pool } from 'pg';
import { z } from 'zod';
import { MarketplacePoller } from '../src/channels/marketplace-poller';
import { must } from '../src/common/assert';
import { AppConfig } from '../src/config/app-config';
import { JOBS } from '../src/jobs/jobs.service';
import { JobsWorker } from '../src/jobs/jobs.worker';
import { bodyOf, createTestApp, fulfilEverything, onlyUnit, placeWebsiteOrder, resetOrders, TestApp } from './test-app';

const POLLER_LOCK_KEY = 0x6573_696d;

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(() => t.close());
beforeEach(async () => {
  await resetOrders(t.prisma);
  t.provider.orders.clear();
  t.shopee.orders.clear();
  t.shopee.refunds.clear();
  t.lazada.orders.clear();
});

describe('MarketplacePoller advisory lock', () => {
  it('skips polling when another replica holds the advisory lock, and polls once released', async () => {
    t.shopee.putRefund({
      channel: 'SHOPEE',
      externalOrderId: 'SHP-LOCK',
      externalRefundId: 'RET-LOCK',
      status: 'APPROVED',
      buyerRefundMyr: '17.64',
      items: [],
    });

    const poller = t.app.get(MarketplacePoller);
    const pool = new Pool({ connectionString: must(process.env.TEST_DATABASE_URL, 'TEST_DATABASE_URL') });
    const client = await pool.connect();
    try {
      await client.query('SELECT pg_advisory_lock($1)', [POLLER_LOCK_KEY]);
      await poller.pollRefunds();
      expect(await t.prisma.job.count({ where: { type: JOBS.channelFetchRefund.type } })).toBe(0);
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [POLLER_LOCK_KEY]);
      client.release();
      await pool.end();
    }

    await poller.pollRefunds();
    expect(await t.prisma.job.count({ where: { type: JOBS.channelFetchRefund.type } })).toBe(1);
  });
});

describe('admin ops endpoints', () => {
  it('paginates /admin/listings and /admin/orders', async () => {
    const page1 = z
      .object({ total: z.number(), limit: z.number(), offset: z.number(), items: z.array(z.object({ id: z.string() })) })
      .parse(bodyOf(await t.http().get('/admin/listings?channel=SHOPEE&limit=5&offset=0')));
    expect(page1.total).toBeGreaterThan(5);
    expect(page1.items).toHaveLength(5);

    await placeWebsiteOrder(t, 'W-OPS-1', [{ sku: 'TH-DAY-1GB-5D', quantity: 1 }], '17.64');
    await placeWebsiteOrder(t, 'W-OPS-2', [{ sku: 'TH-DAY-1GB-5D', quantity: 1 }], '17.64');

    const orders = z
      .object({
        total: z.number(),
        items: z.array(z.object({ externalOrderId: z.string(), channel: z.string() })),
      })
      .parse(bodyOf(await t.http().get('/admin/orders?channel=WEBSITE&limit=1&offset=0')));
    expect(orders.total).toBe(2);
    expect(orders.items).toHaveLength(1);
    expect(orders.items[0]?.channel).toBe('WEBSITE');
  });

  it('lists approved refund lines awaiting provider credit at /admin/refund-lines', async () => {
    await placeWebsiteOrder(t, 'W-OPS-3', [{ sku: 'TH-DAY-1GB-5D', quantity: 1 }], '17.64');
    await fulfilEverything(t);
    const unit = await onlyUnit(t, 'WEBSITE', 'W-OPS-3');
    const req = z
      .object({ id: z.string() })
      .parse(bodyOf(await t.http().post('/website/orders/W-OPS-3/refund-requests').send({ requestId: 'rr-ops', unitIds: [unit.id] })));
    expect((await t.http().post(`/admin/refunds/${req.id}/approve`).send({})).status).toBe(200);

    const pending = z
      .array(z.object({ id: z.string(), providerCreditStatus: z.string(), unit: z.object({ id: z.string() }) }))
      .parse(bodyOf(await t.http().get('/admin/refund-lines?providerCreditStatus=PENDING')));
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ providerCreditStatus: 'PENDING', unit: { id: unit.id } });
  });

  it('purges old DONE/FAILED jobs while keeping recent and PENDING jobs', async () => {
    const oldDate = new Date(Date.now() - 40 * 24 * 60 * 60_000);
    await t.prisma.job.createMany({
      data: [
        { type: 'old.done', payload: {}, status: 'DONE', updatedAt: oldDate },
        { type: 'recent.done', payload: {}, status: 'DONE' },
        { type: 'old.pending', payload: {}, status: 'PENDING', updatedAt: oldDate },
      ],
    });

    const res = z
      .object({ deleted: z.number() })
      .parse(bodyOf(await t.http().post('/admin/jobs/purge').send({ olderThanDays: 30 })));
    expect(res.deleted).toBe(1);
    const remaining = await t.prisma.job.findMany({ select: { type: true } });
    expect(remaining.map((r) => r.type).sort()).toEqual(['old.pending', 'recent.done']);
  });

  it('syncs catalogue idempotently via POST /admin/catalogue/sync', async () => {
    const res = z
      .object({ upserted: z.number(), offSale: z.number(), costChanged: z.number() })
      .parse(bodyOf(await t.http().post('/admin/catalogue/sync')));
    expect(res).toEqual({ upserted: 570, offSale: 0, costChanged: 0 });
  });
});

describe('JobsWorker graceful shutdown', () => {
  it('awaits an in-flight tick before onApplicationShutdown resolves', async () => {
    let finishJob: (() => void) | undefined;
    let started = false;
    let finished = false;
    const spy = jest.spyOn(t.jobs, 'runDue').mockImplementation(() => {
      if (started) return Promise.resolve(0);
      started = true;
      return new Promise<number>((resolve) => {
        finishJob = () => {
          finished = true;
          resolve(1);
        };
      });
    });
    try {
      const config = AppConfig.fromEnv({ ...process.env, JOBS_WORKER: 'true' });
      const worker = new JobsWorker(t.jobs, config);
      worker.onApplicationBootstrap();
      await new Promise((r) => setTimeout(r, 1150));
      expect(started).toBe(true);
      expect(finished).toBe(false);

      let shutdownDone = false;
      const shutdownPromise = worker.onApplicationShutdown().then(() => {
        shutdownDone = true;
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(shutdownDone).toBe(false);

      finishJob?.();
      await shutdownPromise;
      expect(finished).toBe(true);
      expect(shutdownDone).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});
