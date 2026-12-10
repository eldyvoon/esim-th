import { z } from 'zod';
import { hmacSha256Hex, safeEqualHex } from '../hmac';
import type {
  IncomingOrder,
  IncomingRefund,
  MarketplaceGateway,
  PriceTarget,
  RefundRef,
  SettlementLine,
} from '../channel-types';

export interface ShopeeConfig {
  baseUrl: string;
  partnerId: number;
  partnerKey: string;
  shopId: number;
  accessToken: string;
  pushUrl: string;
}

/** Push signature: hex HMAC-SHA256(partner_key, callbackUrl + "|" + rawBody). */
export function shopeePushSignature(pushUrl: string, rawBody: string, partnerKey: string): string {
  return hmacSha256Hex(partnerKey, `${pushUrl}|${rawBody}`);
}

/** Shop-level API signature: HMAC-SHA256(partner_key, partner_id + path + timestamp + access_token + shop_id). */
export function shopeeApiSignature(c: ShopeeConfig, path: string, timestamp: number): string {
  return hmacSha256Hex(c.partnerKey, `${c.partnerId}${path}${timestamp}${c.accessToken}${c.shopId}`);
}

/** Paid and not cancelled. UNPAID waits for payment; IN_CANCEL waits for the cancellation decision. */
const FULFILLABLE = new Set(['READY_TO_SHIP', 'RETRY_SHIP', 'PROCESSED', 'SHIPPED', 'TO_CONFIRM_RECEIVE', 'COMPLETED']);

export const ShopeeOrderDetail = z.object({
  order_sn: z.string(),
  order_status: z.string(),
  create_time: z.number(),
  buyer_username: z.string().optional(),
  item_list: z.array(
    z.object({
      item_id: z.number(),
      model_id: z.number(),
      order_item_id: z.number().optional(),
      model_sku: z.string(),
      item_sku: z.string().optional(),
      model_quantity_purchased: z.number().int().positive(),
      model_discounted_price: z.number(),
    }),
  ),
});

export function mapShopeeOrder(raw: unknown): IncomingOrder {
  const o = ShopeeOrderDetail.parse(raw);
  return {
    channel: 'SHOPEE',
    externalOrderId: o.order_sn,
    channelStatus: o.order_status,
    fulfillable: FULFILLABLE.has(o.order_status),
    cancelled: o.order_status === 'CANCELLED',
    placedAt: new Date(o.create_time * 1000),
    buyerName: o.buyer_username,
    items: o.item_list.map((i) => ({
      externalLineId: `${i.order_item_id ?? i.item_id}:${i.model_id}`,
      sellerSku: i.model_sku || i.item_sku || '',
      quantity: i.model_quantity_purchased,
      unitPriceMyr: i.model_discounted_price.toFixed(2),
    })),
    raw,
  };
}

export const ShopeeReturnDetail = z.object({
  return_sn: z.string(),
  order_sn: z.string(),
  status: z.string(),
  refund_amount: z.number(),
  reason: z.string().optional(),
  item: z.array(z.object({ item_id: z.number(), model_id: z.number(), order_item_id: z.number().optional(), amount: z.number().int() })),
});

export function mapShopeeReturn(raw: unknown): IncomingRefund {
  const r = ShopeeReturnDetail.parse(raw);
  const status = r.status === 'ACCEPTED' ? 'APPROVED' : ['CANCELLED', 'CLOSED'].includes(r.status) ? 'REJECTED' : 'REQUESTED';
  return {
    channel: 'SHOPEE',
    externalOrderId: r.order_sn,
    externalRefundId: r.return_sn,
    status,
    buyerRefundMyr: r.refund_amount.toFixed(2),
    items: r.item.map((i) => ({ externalLineId: `${i.order_item_id ?? i.item_id}:${i.model_id}`, quantity: i.amount })),
    reason: r.reason,
  };
}

/** v2.payment.get_escrow_detail: escrow_amount is what Shopee pays out, net of fees and refunds. */
const EscrowDetail = z.object({ order_income: z.looseObject({ escrow_amount: z.number() }) });

export function mapShopeeEscrow(orderSn: string, raw: unknown): SettlementLine[] {
  const income = EscrowDetail.parse(raw).order_income;
  return [
    {
      source: 'SHOPEE_ESCROW',
      externalId: `${orderSn}:escrow_amount`,
      type: 'ESCROW_AMOUNT',
      amountMyr: income.escrow_amount.toFixed(2),
      occurredAt: new Date(),
      raw: income,
    },
  ];
}

const ShopeeEnvelope = z.object({ error: z.string().optional(), message: z.string().optional(), response: z.unknown() });
const ReturnList = z.object({
  more: z.boolean().default(false),
  return: z.array(z.object({ return_sn: z.string(), order_sn: z.string(), update_time: z.number() })).default([]),
});
const MAX_RETURN_PAGES = 50;

export class ShopeeHttpGateway implements MarketplaceGateway {
  readonly channel = 'SHOPEE' as const;

  constructor(private readonly config: ShopeeConfig) {}

  verifyPush(rawBody: string, authorization: string | undefined): boolean {
    return safeEqualHex(shopeePushSignature(this.config.pushUrl, rawBody, this.config.partnerKey), authorization);
  }

  async fetchOrder(orderSn: string): Promise<IncomingOrder> {
    const res = await this.get('/api/v2/order/get_order_detail', {
      order_sn_list: orderSn,
      response_optional_fields: 'buyer_username,item_list,total_amount',
    });
    const [order] = z.object({ order_list: z.array(z.unknown()).length(1) }).parse(res).order_list;
    return mapShopeeOrder(order);
  }

  async fetchRefund(_orderSn: string, returnSn: string): Promise<IncomingRefund> {
    return mapShopeeReturn(await this.get('/api/v2/returns/get_return_detail', { return_sn: returnSn }));
  }

  async listUpdatedRefunds(since: Date): Promise<RefundRef[]> {
    const refs: RefundRef[] = [];
    const window = {
      update_time_from: String(Math.floor(since.getTime() / 1000)),
      update_time_to: String(Math.floor(Date.now() / 1000)),
    };
    for (let page = 0; page < MAX_RETURN_PAGES; page++) {
      const res = ReturnList.parse(
        await this.get('/api/v2/returns/get_return_list', { page_no: String(page), page_size: '100', ...window }),
      );
      refs.push(...res.return.map((r) => ({ externalOrderId: r.order_sn, externalRefundId: r.return_sn, updatedAt: r.update_time })));
      if (!res.more) return refs;
    }
    throw new Error(`Shopee returns: more than ${MAX_RETURN_PAGES} pages in the polling window`);
  }

  async fetchSettlement(orderSn: string): Promise<SettlementLine[] | null> {
    const res = await this.get('/api/v2/payment/get_escrow_detail', { order_sn: orderSn });
    return EscrowDetail.safeParse(res).success ? mapShopeeEscrow(orderSn, res) : null;
  }

  async updatePrice(target: PriceTarget, priceMyr: string): Promise<void> {
    await this.post('/api/v2/product/update_price', {
      item_id: Number(target.externalItemId),
      price_list: [{ model_id: Number(target.externalSkuId), original_price: Number(priceMyr) }],
    });
  }

  async confirmFulfilment(orderSn: string): Promise<void> {
    await this.post('/api/v2/logistics/ship_order', { order_sn: orderSn, non_integrated: {} });
  }

  private url(path: string, params: Record<string, string> = {}): string {
    const timestamp = Math.floor(Date.now() / 1000);
    const query = new URLSearchParams({
      partner_id: String(this.config.partnerId),
      timestamp: String(timestamp),
      access_token: this.config.accessToken,
      shop_id: String(this.config.shopId),
      sign: shopeeApiSignature(this.config, path, timestamp),
      ...params,
    });
    return `${this.config.baseUrl}${path}?${query.toString()}`;
  }

  private async get(path: string, params: Record<string, string>): Promise<unknown> {
    return this.unwrap(await fetch(this.url(path, params), { signal: AbortSignal.timeout(10_000) }));
  }

  private async post(path: string, body: unknown): Promise<unknown> {
    return this.unwrap(
      await fetch(this.url(path), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      }),
    );
  }

  private async unwrap(res: Response): Promise<unknown> {
    const type = res.headers.get('content-type') ?? '';
    if (!type.includes('json')) {
      const snippet = (await res.text()).slice(0, 120);
      throw new Error(`Shopee ${res.status} non-json: ${snippet}`);
    }
    let raw: unknown;
    try {
      raw = await res.json();
    } catch (error) {
      throw new Error(`Shopee ${res.status} bad json: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
    const body = ShopeeEnvelope.parse(raw);
    if (!res.ok || body.error) throw new Error(`Shopee ${res.status} ${body.error ?? ''} ${body.message ?? ''}`.trim());
    return body.response;
  }
}
