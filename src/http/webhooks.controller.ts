import {
  Body,
  Controller,
  Headers,
  HttpCode,
  Inject,
  Logger,
  Post,
  Req,
  UnauthorizedException,
  type RawBodyRequest,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { MARKETPLACE_GATEWAYS, type MarketplaceGateways } from '../channels/channel-types';
import { errorMessage } from '../common/assert';
import { parseJson, toJsonInput } from '../common/json';
import { parse } from '../common/parse';
import { AppConfig } from '../config/app-config';
import { JOBS, JobsService } from '../jobs/jobs.service';
import { FulfilmentService } from '../orders/fulfilment.service';
import { PrismaService } from '../prisma/prisma.service';
import { verifyProviderSignature } from '../provider/provider-signature';

const PROVIDER_ACK = { code: '0000', msg: 'success' } as const;

const ProviderWebhookBody = z.record(z.string(), z.unknown());
const EventTypeOf = z.object({ data: z.object({ eventType: z.number() }) });

const id = z.union([z.string(), z.number()]).transform(String);

const ShopeePush = z.object({
  code: z.number(),
  timestamp: z.number(),
  data: z.looseObject({ ordersn: z.string().optional(), status: z.string().optional(), update_time: z.number().optional() }),
});

const LazadaPush = z.object({
  message_type: z.number(),
  timestamp: z.number(),
  // Only trade (0) and reverse (10) messages are handled; other types may carry other fields.
  data: z.looseObject({
    trade_order_id: id.optional(),
    reverse_order_id: id.optional(),
    order_status: z.string().optional(),
    reverse_status: z.string().optional(),
    status_update_time: z.number().optional(),
  }),
});

@Controller('webhooks')
export class WebhooksController {
  private readonly logger = new Logger(WebhooksController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobsService,
    private readonly fulfilment: FulfilmentService,
    private readonly config: AppConfig,
    @Inject(MARKETPLACE_GATEWAYS) private readonly gateways: MarketplaceGateways,
  ) {}

  /**
   * eSIM provider callback. Must answer {"code":"0000","msg":"success"} within 10 s, also for
   * events we cannot match. Handling is idempotent (state-conditional writes), so retries are safe.
   * Processing is inline (a few indexed writes); delivery and other side effects are queued as jobs.
   */
  @Post('provider')
  @HttpCode(200)
  async provider(@Body() rawBody: unknown) {
    const body = parse(ProviderWebhookBody, rawBody);
    if (!verifyProviderSignature(body, this.config.env.PROVIDER_WEBHOOK_SECRET)) {
      this.logger.warn('Rejected provider webhook with a bad signature');
      throw new UnauthorizedException('Bad signature');
    }
    const eventType = EventTypeOf.safeParse(body).data?.data.eventType ?? null;
    const event = await this.prisma.providerWebhookEvent.create({ data: { eventType, payload: toJsonInput(body) } });
    try {
      await this.fulfilment.handleProviderEvent(body);
      await this.prisma.providerWebhookEvent.update({ where: { id: event.id }, data: { processedAt: new Date() } });
    } catch (error) {
      // Answering non-success makes the provider retry; that is what we want for transient errors.
      await this.prisma.providerWebhookEvent.update({ where: { id: event.id }, data: { error: errorMessage(error) } });
      throw error;
    }
    return PROVIDER_ACK;
  }

  /**
   * Shopee push (code 3 = order status). Returns 204 with an empty body as Shopee expects. The push
   * only names the order; a job fetches the current detail. Returns/refunds are not pushed to this
   * app type and are polled instead (see MarketplacePoller).
   */
  @Post('shopee')
  @HttpCode(204)
  async shopee(@Req() req: RawBodyRequest<Request>, @Headers('authorization') authorization?: string) {
    const raw = req.rawBody?.toString('utf8') ?? '';
    if (!this.gateways.SHOPEE.verifyPush(raw, authorization)) throw new UnauthorizedException('Bad signature');
    const push = parse(ShopeePush, parseJson(raw));
    const { ordersn, status = 'unknown', update_time: updatedAt = push.timestamp } = push.data;
    if (push.code !== 3 || !ordersn) return;
    await this.jobs.enqueue(this.prisma, JOBS.channelFetchOrder, { channel: 'SHOPEE', externalOrderId: ordersn }, {
      dedupeKey: `shopee:order:${ordersn}:${status}:${updatedAt}`,
    });
  }

  /** Lazada push: message_type 0 = trade order changed, 10 = reverse order (cancel/return/refund) changed. */
  @Post('lazada')
  @HttpCode(200)
  async lazada(@Req() req: RawBodyRequest<Request>, @Headers('authorization') authorization?: string) {
    const raw = req.rawBody?.toString('utf8') ?? '';
    if (!this.gateways.LAZADA.verifyPush(raw, authorization)) throw new UnauthorizedException('Bad signature');
    const push = parse(LazadaPush, parseJson(raw));
    const d = push.data;
    const updatedAt = d.status_update_time ?? push.timestamp;
    if (push.message_type === 0 && d.trade_order_id) {
      await this.jobs.enqueue(this.prisma, JOBS.channelFetchOrder, { channel: 'LAZADA', externalOrderId: d.trade_order_id }, {
        dedupeKey: `lazada:order:${d.trade_order_id}:${d.order_status ?? 'unknown'}:${updatedAt}`,
      });
    } else if (push.message_type === 10 && d.trade_order_id && d.reverse_order_id) {
      await this.jobs.enqueue(
        this.prisma,
        JOBS.channelFetchRefund,
        { channel: 'LAZADA', externalOrderId: d.trade_order_id, externalRefundId: d.reverse_order_id },
        { dedupeKey: `lazada:reverse:${d.reverse_order_id}:${d.reverse_status ?? 'unknown'}:${updatedAt}` },
      );
    } else {
      this.logger.log(`Ignoring Lazada message_type ${push.message_type}`);
    }
    return {};
  }
}
