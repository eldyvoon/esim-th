import 'dotenv/config';
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { z } from 'zod';
import { AppModule } from '../src/app.module';
import { MARKETPLACE_GATEWAYS, type MarketplaceGateways } from '../src/channels/channel-types';
import { ESIM_DELIVERY, RecordingEsimDelivery } from '../src/channels/esim-delivery';
import { FakeMarketplaceGateway } from '../src/channels/fake-marketplace.gateway';
import { must } from '../src/common/assert';
import { JobsService } from '../src/jobs/jobs.service';
import type { Channel } from '../src/generated/prisma/enums';
import { PrismaService } from '../src/prisma/prisma.service';
import { FakeProviderClient } from '../src/provider/fake-provider.client';
import { PROVIDER_API } from '../src/provider/provider-api';

export interface TestApp {
  app: INestApplication<App>;
  http: () => ReturnType<typeof request>;
  prisma: PrismaService;
  jobs: JobsService;
  provider: FakeProviderClient;
  shopee: FakeMarketplaceGateway;
  lazada: FakeMarketplaceGateway;
  delivery: RecordingEsimDelivery;
  close: () => Promise<void>;
}

/** Narrows a DI-provided value to the class the test expects, failing loudly otherwise. */
function instanceOf<T>(value: unknown, ctor: abstract new (...args: never[]) => T): T {
  if (value instanceof ctor) return value;
  throw new Error(`Expected an instance of ${ctor.name}`);
}

export function env(name: string): string {
  return must(process.env[name], `env ${name}`);
}

/** The single element of a list, asserting there is exactly one. */
export function only<T>(items: readonly T[]): T {
  expect(items).toHaveLength(1);
  return must(items[0], 'only element');
}

export function at<T>(items: readonly T[], index: number): T {
  return must(items[index], `element ${index}`);
}

/** A supertest response body, as `unknown` (supertest types it `any`). */
export function bodyOf(res: { body: unknown }): unknown {
  return res.body;
}

export function idOf(res: { body: unknown }): string {
  return z.object({ id: z.string() }).parse(res.body).id;
}

/** The real application against the test database, with fake provider/marketplaces and no worker. */
export async function createTestApp(): Promise<TestApp> {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  process.env.JOBS_WORKER = 'false';
  process.env.PROVIDER_MODE = 'fake';
  process.env.CHANNEL_MODE = 'fake';
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication<INestApplication<App>>({ rawBody: true, logger: false });
  await app.init();
  const gateways = app.get<MarketplaceGateways>(MARKETPLACE_GATEWAYS);
  return {
    app,
    http: () => request(app.getHttpServer()),
    prisma: app.get(PrismaService),
    jobs: app.get(JobsService),
    provider: instanceOf(app.get<unknown>(PROVIDER_API), FakeProviderClient),
    shopee: instanceOf(gateways.SHOPEE, FakeMarketplaceGateway),
    lazada: instanceOf(gateways.LAZADA, FakeMarketplaceGateway),
    delivery: instanceOf(app.get<unknown>(ESIM_DELIVERY), RecordingEsimDelivery),
    close: () => app.close(),
  };
}

/** Empties everything order-related; the seeded catalogue and listings stay. */
export async function resetOrders(prisma: PrismaService): Promise<void> {
  await prisma.$executeRawUnsafe('TRUNCATE "Order", "Job", "ProviderWebhookEvent" CASCADE');
  await prisma.listingVariation.updateMany({
    data: { priceOverrideMyr: null, externalSkuId: null, lastPushedPriceMyr: null, lastPushedAt: null },
  });
  await prisma.listing.updateMany({ data: { externalItemId: null } });
  await prisma.providerProduct.updateMany({ data: { onSale: true } });
  await prisma.pricingConfig.update({ where: { id: 'default' }, data: { markup: '1.5', usdToMyr: '4.00' } });
}

/** Website order through the real endpoint. */
export async function placeWebsiteOrder(
  t: TestApp,
  orderId: string,
  items: { sku: string; quantity: number }[],
  amountMyr: string,
  feeMyr = '0',
): Promise<void> {
  const res = await t
    .http()
    .post('/website/orders')
    .send({ orderId, buyer: { email: 'buyer@example.com' }, items, payment: { reference: `pay-${orderId}`, amountMyr, feeMyr } });
  if (res.status !== 200) throw new Error(`placeWebsiteOrder ${res.status}: ${JSON.stringify(bodyOf(res))}`);
}

/** The provider issues every outstanding eSIM: signed eventType=1 webhooks through the endpoint. */
export async function issueAll(t: TestApp): Promise<void> {
  for (const order of t.provider.orders.values()) {
    if (order.qrCode || order.orderStatus === 'FAILED') continue;
    const res = await t.http().post('/webhooks/provider').send(t.provider.issue(order.orderNo));
    if (res.status !== 200) throw new Error(`webhook ${res.status}`);
  }
}

/** Order placed → purchases sent → eSIMs issued → delivered. */
export async function fulfilEverything(t: TestApp): Promise<void> {
  await t.jobs.drain();
  await issueAll(t);
  await t.jobs.drain();
}

/** Makes every queued job due now (skips retry backoff and scheduled reconciles). */
export async function makeJobsDue(t: TestApp): Promise<void> {
  await t.prisma.job.updateMany({ where: { status: 'PENDING' }, data: { runAt: new Date() } });
}

/** Jobs that failed or are waiting to retry after an error. */
export function erroredJobs(t: TestApp): Promise<number> {
  return t.prisma.job.count({ where: { OR: [{ status: 'FAILED' }, { lastError: { not: null } }] } });
}

export async function unitsOf(t: TestApp, channel: Channel, externalOrderId: string) {
  return t.prisma.esimUnit.findMany({
    where: { orderItem: { order: { channel, externalOrderId } } },
    include: { purchases: { orderBy: { attempt: 'asc' } }, refundLines: true, orderItem: true },
    orderBy: [{ orderItem: { externalLineId: 'asc' } }, { unitIndex: 'asc' }],
  });
}

export async function onlyUnit(t: TestApp, channel: Channel, externalOrderId: string) {
  return only(await unitsOf(t, channel, externalOrderId));
}

/** The one order the fake provider has received so far. */
export function onlyProviderOrder(t: TestApp) {
  return only([...t.provider.orders.values()]);
}
