import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { z } from 'zod';
import type { ProviderPurchase } from '../generated/prisma/client';
import { ESIM_DELIVERY, type EsimDelivery } from '../channels/esim-delivery';
import { MARKETPLACE_GATEWAYS, type MarketplaceGateways } from '../channels/channel-types';
import { JOBS, JobsService } from '../jobs/jobs.service';
import { PrismaService, Tx } from '../prisma/prisma.service';
import {
  PROVIDER_API,
  ProviderBusinessError,
  RETRYABLE_ISSUE_CODES,
  type ProviderApi,
  type ProviderOrderInfo,
} from '../provider/provider-api';
import { enqueueFulfilmentIfDone } from './fulfilment-complete';
import { providerChannelOrderNo } from './order-ingest.service';

const MAX_PURCHASE_ATTEMPTS = 3;
const RECONCILE_AFTER_MS = 15 * 60_000;

/** order/create subCodes meaning the product is not sellable right now; it goes off sale until the next catalogue sync. */
const NOT_ON_SALE_CODES = new Set(['4001', '4002', '4013']);

const EventTypeOf = z.object({ data: z.object({ eventType: z.number() }) });

const OrderCreatedEvent = z.object({
  code: z.string(),
  msg: z.string().optional(),
  data: z.object({
    eventType: z.literal(1),
    idempotencyKey: z.string().optional(),
    orderInfo: z
      .object({
        orderNo: z.string().optional(),
        channelOrderNo: z.string().optional(),
        iccid: z.string().optional(),
        qrCode: z.string().optional(),
      })
      .default({}),
  }),
});

const ProfileEvent = z.object({
  data: z.object({
    eventType: z.literal(4),
    data: z.array(z.object({ iccid: z.string(), state: z.string(), updateTime: z.string().optional() })),
  }),
});

const OrderStatusEvent = z.object({
  data: z.object({
    eventType: z.literal(5),
    data: z.array(
      z.object({
        orderNo: z.string(),
        iccid: z.string().optional(),
        orderStatus: z.string(),
        statusChangeTime: z.string().optional(),
      }),
    ),
  }),
});

type IssueResult = 'issued' | 'duplicate' | 'late-for-refunded-unit' | 'surplus';

/** order/orders says this purchase will not produce an eSIM. Anything else still missing a card is pending. */
function issueFailure(info: ProviderOrderInfo): { code: string; message: string } | null {
  if (info.profileStatus === 'failed') return { code: 'failed', message: 'Provider profileStatus failed' };
  if (info.orderStatus === 'ABANDON') return { code: 'ABANDON', message: 'Provider orderStatus ABANDON' };
  return null;
}

@Injectable()
export class FulfilmentService implements OnModuleInit {
  private readonly logger = new Logger(FulfilmentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobsService,
    @Inject(PROVIDER_API) private readonly provider: ProviderApi,
    @Inject(ESIM_DELIVERY) private readonly delivery: EsimDelivery,
    @Inject(MARKETPLACE_GATEWAYS) private readonly gateways: MarketplaceGateways,
  ) {}

  onModuleInit(): void {
    this.jobs.register(JOBS.providerPurchase, ({ purchaseId }) => this.submitPurchase(purchaseId));
    this.jobs.register(JOBS.providerReconcile, ({ purchaseId }) => this.reconcile(purchaseId));
    this.jobs.register(JOBS.esimDeliver, ({ unitId }) => this.deliver(unitId));
    this.jobs.register(JOBS.channelFulfil, ({ orderId }) => this.confirmChannelFulfilment(orderId));
  }

  /**
   * Job: order/create for one purchase attempt. Transient failures (timeouts, 2000, 0429) throw, so
   * the job retries with the same idempotencyKey and the provider cannot issue a second eSIM for it.
   * subCode 5000 ("this key is still processing") means the provider already has the request: the
   * purchase counts as submitted and waits for the webhook or the reconcile job.
   */
  async submitPurchase(purchaseId: string): Promise<void> {
    const purchase = await this.prisma.providerPurchase.findUniqueOrThrow({ where: { id: purchaseId }, include: { unit: true } });
    if (purchase.status !== 'CREATED') return;
    if (purchase.unit.status === 'REFUNDED' || purchase.unit.iccid) {
      await this.prisma.providerPurchase.updateMany({
        where: { id: purchaseId, status: 'CREATED' },
        data: { status: 'FAILED', errorCode: 'NOT_NEEDED', errorMessage: 'Unit refunded or already issued', completedAt: new Date() },
      });
      return;
    }

    let orderNo: string | null = null;
    try {
      ({ orderNo } = await this.provider.createOrder({
        productCode: purchase.productCode,
        channelOrderNo: purchase.channelOrderNo,
        idempotencyKey: purchase.idempotencyKey,
      }));
    } catch (error) {
      if (!(error instanceof ProviderBusinessError)) throw error;
      if (!error.stillProcessing) {
        const code = error.subCode || error.code;
        await this.prisma.$transaction(async (tx) => {
          if (NOT_ON_SALE_CODES.has(code)) {
            await tx.providerProduct.update({ where: { productCode: purchase.productCode }, data: { onSale: false } });
          }
          await this.failAttempt(tx, purchase, code, error.message);
        });
        return;
      }
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.providerPurchase.updateMany({
        where: { id: purchaseId, status: 'CREATED' },
        data: { status: 'SUBMITTED', providerOrderNo: orderNo, submittedAt: new Date() },
      });
      await tx.esimUnit.updateMany({ where: { id: purchase.unitId, status: 'PENDING' }, data: { status: 'PURCHASING' } });
      await this.jobs.enqueue(tx, JOBS.providerReconcile, { purchaseId }, {
        dedupeKey: `reconcile:${purchaseId}`,
        runAt: new Date(Date.now() + RECONCILE_AFTER_MS),
      });
    });
  }

  /** Handles a provider webhook whose signature has already been verified. */
  async handleProviderEvent(body: unknown): Promise<void> {
    const eventType = EventTypeOf.safeParse(body).data?.data.eventType;
    if (eventType === 1) return this.onOrderCreated(OrderCreatedEvent.parse(body));
    if (eventType === 4) return this.onProfileChanged(ProfileEvent.parse(body));
    if (eventType === 5) return this.onOrderStatusChanged(OrderStatusEvent.parse(body));
    this.logger.log(`Ignoring provider event type ${String(eventType)}`);
  }

  private async onOrderCreated(event: z.infer<typeof OrderCreatedEvent>): Promise<void> {
    const { idempotencyKey } = event.data;
    const { channelOrderNo, orderNo, iccid, qrCode } = event.data.orderInfo;
    const purchase =
      (idempotencyKey && (await this.prisma.providerPurchase.findUnique({ where: { idempotencyKey } }))) ||
      (channelOrderNo && (await this.prisma.providerPurchase.findUnique({ where: { channelOrderNo } }))) ||
      null;
    if (!purchase) {
      this.logger.warn(`eventType=1 for unknown purchase (key ${idempotencyKey}, channelOrderNo ${channelOrderNo})`);
      return;
    }
    if (event.code !== '0000') {
      await this.prisma.$transaction((tx) => this.failAttempt(tx, purchase, event.code, event.msg ?? 'issue failed'));
      return;
    }
    if (!iccid || !qrCode) throw new Error(`eventType=1 success without iccid/qrCode for ${purchase.id}`);
    const result = await this.prisma.$transaction((tx) => this.applyIssued(tx, purchase, { orderNo, iccid, qrCode }));
    if (result === 'surplus') this.logger.error(`Purchase ${purchase.id} issued a second eSIM for unit ${purchase.unitId}: request a provider refund`);
  }

  /**
   * Stores an issued eSIM against its unit exactly once. Every write is conditional on the current
   * state, so duplicate webhooks, a reconcile racing the webhook, or a refund racing the issue
   * all end in one consistent state.
   */
  private async applyIssued(
    tx: Tx,
    purchase: ProviderPurchase,
    info: { orderNo?: string; iccid: string; qrCode: string },
  ): Promise<IssueResult> {
    const now = new Date();
    const claimed = await tx.providerPurchase.updateMany({
      where: { id: purchase.id, status: { not: 'ISSUED' } },
      data: { status: 'ISSUED', providerOrderNo: info.orderNo ?? purchase.providerOrderNo, iccid: info.iccid, completedAt: now },
    });
    if (claimed.count === 0) return 'duplicate';

    const esim = { iccid: info.iccid, qrCode: info.qrCode, providerOrderNo: info.orderNo ?? purchase.providerOrderNo, issuedAt: now };
    const issued = await tx.esimUnit.updateMany({
      where: { id: purchase.unitId, iccid: null, status: { in: ['PENDING', 'PURCHASING', 'FAILED'] } },
      data: { ...esim, status: 'ISSUED', failureReason: null },
    });
    if (issued.count === 1) {
      await this.jobs.enqueue(tx, JOBS.esimDeliver, { unitId: purchase.unitId }, { dedupeKey: `deliver:${purchase.unitId}` });
      return 'issued';
    }

    // Refunded while the purchase was in flight: keep the eSIM on record (never deliver it) and
    // turn the refund line into a provider credit to claim, since we now paid for it.
    const late = await tx.esimUnit.updateMany({ where: { id: purchase.unitId, iccid: null, status: 'REFUNDED' }, data: esim });
    if (late.count === 1) {
      await tx.refundLine.updateMany({
        where: {
          unitId: purchase.unitId,
          providerCreditStatus: 'NOT_APPLICABLE',
          refund: { status: { in: ['APPROVED', 'REQUESTED'] } },
        },
        data: { providerCreditStatus: 'PENDING', usageAtRefund: 'UNUSED' },
      });
      return 'late-for-refunded-unit';
    }
    return 'surplus';
  }

  /** A purchase attempt definitively failed: retry with a new attempt (new key) or fail the unit. */
  private async failAttempt(tx: Tx, purchase: ProviderPurchase, code: string, message: string): Promise<void> {
    const failed = await tx.providerPurchase.updateMany({
      where: { id: purchase.id, status: { in: ['CREATED', 'SUBMITTED'] } },
      data: { status: 'FAILED', errorCode: code, errorMessage: message, completedAt: new Date() },
    });
    if (failed.count === 0) return;

    if (RETRYABLE_ISSUE_CODES.has(code) && purchase.attempt < MAX_PURCHASE_ATTEMPTS) {
      const reset = await tx.esimUnit.updateMany({
        where: { id: purchase.unitId, status: { in: ['PENDING', 'PURCHASING'] } },
        data: { status: 'PENDING' },
      });
      if (reset.count === 0) return;
      const unit = await tx.esimUnit.findUniqueOrThrow({ where: { id: purchase.unitId }, include: { orderItem: { include: { order: true } } } });
      const attempt = purchase.attempt + 1;
      const next = await tx.providerPurchase.create({
        data: {
          unitId: purchase.unitId,
          attempt,
          idempotencyKey: randomUUID(),
          channelOrderNo: providerChannelOrderNo(unit.orderItem.order.channel, unit.orderItem.order.externalOrderId, unit.id, attempt),
          productCode: purchase.productCode,
          costUsd: purchase.costUsd,
          usdToMyr: purchase.usdToMyr,
        },
      });
      await this.jobs.enqueue(tx, JOBS.providerPurchase, { purchaseId: next.id }, {
        dedupeKey: `purchase:${next.id}`,
        runAt: new Date(Date.now() + purchase.attempt * 5 * 60_000),
      });
      return;
    }
    await tx.esimUnit.updateMany({
      where: { id: purchase.unitId, status: { in: ['PENDING', 'PURCHASING'] } },
      data: { status: 'FAILED', failureReason: `Provider ${code}: ${message}` },
    });
  }

  /** Job: the eventType=1 webhook is late; ask the provider directly (order/orders by channelOrderNo). */
  private async reconcile(purchaseId: string): Promise<void> {
    const purchase = await this.prisma.providerPurchase.findUniqueOrThrow({ where: { id: purchaseId } });
    if (purchase.status !== 'SUBMITTED') return;
    const [info] = await this.provider.findOrders({ channelOrderNo: purchase.channelOrderNo });
    if (info) {
      const failure = issueFailure(info);
      if (failure) {
        await this.prisma.$transaction((tx) => this.failAttempt(tx, purchase, failure.code, failure.message));
        return;
      }
    }
    const iccid = info?.cardInfo?.iccid;
    const qrCode = info?.qrCode;
    // No row yet, or a row that is still waiting on a card: the job retries. A failed or abandoned
    // order was handled above, so this throw is only the genuinely pending case.
    if (!info || !iccid || !qrCode) throw new Error(`Purchase ${purchaseId} not issued yet`);
    await this.prisma.$transaction((tx) => this.applyIssued(tx, purchase, { orderNo: info.orderNo, iccid, qrCode }));
  }

  private async onOrderStatusChanged(event: z.infer<typeof OrderStatusEvent>): Promise<void> {
    for (const e of event.data.data) {
      const at = e.statusChangeTime ? new Date(e.statusChangeTime) : new Date();
      await this.prisma.esimUnit.updateMany({
        where: {
          OR: [{ providerOrderNo: e.orderNo }, ...(e.iccid ? [{ iccid: e.iccid }] : [])],
          AND: [{ OR: [{ providerStatusAt: null }, { providerStatusAt: { lt: at } }] }],
        },
        data: { providerOrderStatus: e.orderStatus, providerStatusAt: at },
      });
    }
  }

  private async onProfileChanged(event: z.infer<typeof ProfileEvent>): Promise<void> {
    for (const e of event.data.data) {
      const at = e.updateTime ? new Date(e.updateTime) : new Date();
      await this.prisma.esimUnit.updateMany({
        where: { iccid: e.iccid, OR: [{ profileStateAt: null }, { profileStateAt: { lt: at } }] },
        data: { profileState: e.state, profileStateAt: at },
      });
    }
  }

  /** Job: sends an issued eSIM to the buyer, once. Refunded units are skipped. */
  private async deliver(unitId: string): Promise<void> {
    const unit = await this.prisma.esimUnit.findUniqueOrThrow({
      where: { id: unitId },
      include: { orderItem: { include: { order: true, variation: { include: { product: true } } } } },
    });
    if (unit.status !== 'ISSUED' || !unit.iccid || !unit.qrCode) return;
    const order = unit.orderItem.order;
    await this.delivery.deliver({
      channel: order.channel,
      externalOrderId: order.externalOrderId,
      buyerEmail: order.buyerEmail,
      unitId,
      productName: unit.orderItem.variation.product.name,
      iccid: unit.iccid,
      qrCode: unit.qrCode,
    });
    await this.prisma.$transaction(async (tx) => {
      await tx.esimUnit.updateMany({ where: { id: unitId, status: 'ISSUED' }, data: { status: 'DELIVERED', deliveredAt: new Date() } });
      await enqueueFulfilmentIfDone(tx, this.jobs, order.id);
    });
  }

  private async confirmChannelFulfilment(orderId: string): Promise<void> {
    const order = await this.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { items: { where: { units: { some: { status: 'DELIVERED' } } } } },
    });
    if (order.channel === 'WEBSITE') return;
    await this.gateways[order.channel].confirmFulfilment(
      order.externalOrderId,
      order.items.map((i) => i.externalLineId),
    );
  }
}
