import { createHmac } from 'node:crypto';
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

export interface LazadaConfig {
  baseUrl: string;
  appKey: string;
  appSecret: string;
  accessToken: string;
}

/** Push signature: hex HMAC-SHA256(app_secret, app_key + rawBody). */
export function lazadaPushSignature(appKey: string, rawBody: string, appSecret: string): string {
  return hmacSha256Hex(appSecret, appKey + rawBody);
}

/** Escapes text interpolated into Lazada's XML price-update payload. */
export function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/** API signature: uppercase hex HMAC-SHA256(app_secret, apiPath + sorted k1v1k2v2...). */
export function lazadaApiSignature(apiPath: string, params: Record<string, string>, appSecret: string): string {
  const base =
    apiPath +
    Object.entries(params)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => k + v)
      .join('');
  return createHmac('sha256', appSecret).update(base, 'utf8').digest('hex').toUpperCase();
}

/** Lazada splits quantity into one order item per unit; each item carries its own status. */
export const LazadaOrder = z.object({
  order_id: z.union([z.string(), z.number()]).transform(String),
  created_at: z.string(),
  customer_first_name: z.string().optional(),
  items: z.array(
    z.object({
      order_item_id: z.union([z.string(), z.number()]).transform(String),
      sku: z.string(),
      paid_price: z.union([z.string(), z.number()]).transform(Number),
      status: z.string(),
    }),
  ),
});

const LAZADA_FULFILLABLE = new Set(['pending', 'packed', 'ready_to_ship', 'shipped', 'delivered', 'confirmed']);

export function mapLazadaOrder(raw: unknown): IncomingOrder {
  const o = LazadaOrder.parse(raw);
  const statuses = [...new Set(o.items.map((i) => i.status))];
  const live = o.items.filter((i) => i.status !== 'canceled');
  return {
    channel: 'LAZADA',
    externalOrderId: o.order_id,
    channelStatus: statuses.join(','),
    fulfillable: live.length > 0 && live.every((i) => LAZADA_FULFILLABLE.has(i.status)),
    cancelled: live.length === 0,
    placedAt: new Date(o.created_at),
    buyerName: o.customer_first_name,
    items: o.items.map((i) => ({
      externalLineId: i.order_item_id,
      sellerSku: i.sku,
      quantity: 1,
      unitPriceMyr: i.paid_price.toFixed(2),
      cancelled: i.status === 'canceled',
    })),
    raw,
  };
}

export const LazadaReverseOrder = z.object({
  reverse_order_id: z.union([z.string(), z.number()]).transform(String),
  trade_order_id: z.union([z.string(), z.number()]).transform(String),
  reverse_order_lines: z.array(
    z.object({
      trade_order_line_id: z.union([z.string(), z.number()]).transform(String),
      reverse_status: z.string(),
      refund_amount: z.union([z.string(), z.number()]).transform(Number),
      reason_text: z.string().optional(),
    }),
  ),
});

const REFUNDED = new Set(['REFUND_SUCCESS', 'CANCEL_SUCCESS', 'CANCEL_REFUND_ISSUED']);
const REJECTED = new Set(['REQUEST_REJECT', 'REQUEST_CANCEL', 'CANCEL_REJECT']);

export function mapLazadaReverseOrder(raw: unknown): IncomingRefund {
  const r = LazadaReverseOrder.parse(raw);
  const lines = r.reverse_order_lines;
  const status = lines.every((l) => REFUNDED.has(l.reverse_status))
    ? 'APPROVED'
    : lines.every((l) => REJECTED.has(l.reverse_status))
      ? 'REJECTED'
      : 'REQUESTED';
  return {
    channel: 'LAZADA',
    externalOrderId: r.trade_order_id,
    externalRefundId: r.reverse_order_id,
    status,
    buyerRefundMyr: lines.reduce((s, l) => s + l.refund_amount, 0).toFixed(2),
    items: lines.map((l) => ({ externalLineId: l.trade_order_line_id, quantity: 1 })),
    reason: lines[0]?.reason_text,
  };
}

/** /finance/transaction/details/get lines for one order: item price credit, fees, commission, refunds. */
export function mapLazadaTransactions(raw: unknown): SettlementLine[] {
  const rows = z
    .array(
      z.object({
        transaction_number: z.string(),
        transaction_type: z.string(),
        amount: z.union([z.string(), z.number()]).transform((v) => Number(String(v).replace(/,/g, ''))),
        transaction_date: z.string(),
      }),
    )
    .parse(raw);
  return rows.map((t) => ({
    source: 'LAZADA_FINANCE',
    externalId: t.transaction_number,
    type: t.transaction_type,
    amountMyr: t.amount.toFixed(2),
    occurredAt: new Date(t.transaction_date),
    raw: t,
  }));
}

const LazadaEnvelope = z.object({ code: z.string(), message: z.string().optional(), data: z.unknown() });

export class LazadaHttpGateway implements MarketplaceGateway {
  readonly channel = 'LAZADA' as const;

  constructor(private readonly config: LazadaConfig) {}

  verifyPush(rawBody: string, authorization: string | undefined): boolean {
    return safeEqualHex(lazadaPushSignature(this.config.appKey, rawBody, this.config.appSecret), authorization);
  }

  async fetchOrder(orderId: string): Promise<IncomingOrder> {
    const order = z.record(z.string(), z.unknown()).parse(await this.call('/order/get', { order_id: orderId }));
    const items = await this.call('/order/items/get', { order_id: orderId });
    return mapLazadaOrder({ ...order, items });
  }

  async fetchRefund(_orderId: string, reverseOrderId: string): Promise<IncomingRefund> {
    return mapLazadaReverseOrder(await this.call('/order/reverse/return/detail/list', { reverse_order_id: reverseOrderId }));
  }

  /** Reverse orders are pushed (message_type 10), so there is nothing to poll. */
  listUpdatedRefunds(_since: Date): Promise<RefundRef[]> {
    return Promise.resolve([]);
  }

  async fetchSettlement(orderId: string): Promise<SettlementLine[] | null> {
    const rows = await this.call('/finance/transaction/details/get', { trade_order_id: orderId });
    const lines = mapLazadaTransactions(rows);
    return lines.length > 0 ? lines : null;
  }

  async updatePrice(target: PriceTarget, priceMyr: string): Promise<void> {
    const payload =
      `<Request><Product><Skus><Sku><ItemId>${escapeXml(target.externalItemId)}</ItemId>` +
      `<SkuId>${escapeXml(target.externalSkuId)}</SkuId>` +
      `<SellerSku>${escapeXml(target.sellerSku)}</SellerSku><Price>${escapeXml(priceMyr)}</Price>` +
      `</Sku></Skus></Product></Request>`;
    await this.call('/product/price_quantity/update', { payload }, 'POST');
  }

  async confirmFulfilment(_orderId: string, orderItemIds: string[]): Promise<void> {
    await this.call('/order/rts', { order_item_ids: JSON.stringify(orderItemIds.map(Number)), delivery_type: 'dropship' }, 'POST');
  }

  private async call(apiPath: string, params: Record<string, string>, method: 'GET' | 'POST' = 'GET'): Promise<unknown> {
    const all: Record<string, string> = {
      app_key: this.config.appKey,
      timestamp: String(Date.now()),
      sign_method: 'sha256',
      access_token: this.config.accessToken,
      ...params,
    };
    all.sign = lazadaApiSignature(apiPath, all, this.config.appSecret);
    const query = new URLSearchParams(all);
    const res = await fetch(
      method === 'GET' ? `${this.config.baseUrl}${apiPath}?${query.toString()}` : `${this.config.baseUrl}${apiPath}`,
      {
        method,
        ...(method === 'POST' ? { body: query, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } } : {}),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!res.ok) {
      const snippet = (await res.text()).slice(0, 120);
      throw new Error(`Lazada ${apiPath} http ${res.status}: ${snippet}`);
    }
    const type = res.headers.get('content-type') ?? '';
    if (!type.includes('json')) {
      const snippet = (await res.text()).slice(0, 120);
      throw new Error(`Lazada ${apiPath} non-json: ${snippet}`);
    }
    const body = LazadaEnvelope.parse(await res.json());
    if (body.code !== '0') throw new Error(`Lazada ${apiPath} ${body.code} ${body.message ?? ''}`.trim());
    return body.data;
  }
}
