import type { Channel, TransactionSource } from '../generated/prisma/enums';

export type Marketplace = Exclude<Channel, 'WEBSITE'>;

/** An order from any channel, normalised. Ingesting the same one twice is a no-op. */
export interface IncomingOrder {
  channel: Channel;
  externalOrderId: string;
  channelStatus: string;
  /** Paid and not cancelled: eSIMs should be bought now. */
  fulfillable: boolean;
  /** Cancelled on the channel: every not-yet-refunded unit is refunded in full. */
  cancelled: boolean;
  placedAt: Date;
  buyerName?: string;
  buyerEmail?: string;
  items: IncomingOrderItem[];
  /** Website only: captured payment, written atomically with the order under sale:/fee: keys. */
  payment?: { amountMyr: string; feeMyr: string };
  raw?: unknown;
}

export interface IncomingOrderItem {
  externalLineId: string;
  /** Our seller SKU (Shopee model_sku / Lazada SellerSku / website SKU). */
  sellerSku: string;
  quantity: number;
  /** What the buyer paid per unit, MYR. */
  unitPriceMyr: string;
  /** Line cancelled on the platform (Lazada cancels per item): never buy eSIMs for it. */
  cancelled?: boolean;
}

/** A refund/return/cancellation from a marketplace, normalised. */
export interface IncomingRefund {
  channel: Marketplace;
  externalOrderId: string;
  externalRefundId: string;
  status: 'REQUESTED' | 'APPROVED' | 'REJECTED';
  /** Total refunded to the buyer, MYR (as reported by the platform). */
  buyerRefundMyr: string;
  /** Lines and unit counts refunded. Empty means the whole order. */
  items: { externalLineId: string; quantity: number }[];
  reason?: string;
}

/** Money that reached our account for an order (Shopee escrow, Lazada finance lines). */
export interface SettlementLine {
  source: TransactionSource;
  externalId: string;
  type: string;
  amountMyr: string;
  occurredAt: Date;
  raw?: unknown;
}

export interface RefundRef {
  externalOrderId: string;
  externalRefundId: string;
  /** Platform update time; part of the job dedupe key so each change is fetched once. */
  updatedAt: number;
}

export interface PriceTarget {
  externalItemId: string;
  externalSkuId: string;
  sellerSku: string;
}

export interface MarketplaceGateway {
  readonly channel: Marketplace;
  verifyPush(rawBody: string, authorization: string | undefined): boolean;
  fetchOrder(externalOrderId: string): Promise<IncomingOrder>;
  fetchRefund(externalOrderId: string, externalRefundId: string): Promise<IncomingRefund>;
  /** Refunds updated since a time, for platforms that do not push them (Shopee returns). */
  listUpdatedRefunds(since: Date): Promise<RefundRef[]>;
  /** Null while the platform has not settled the order yet. */
  fetchSettlement(externalOrderId: string): Promise<SettlementLine[] | null>;
  updatePrice(target: PriceTarget, priceMyr: string): Promise<void>;
  /** Marks the (virtual) order shipped so the platform can complete it and release funds. */
  confirmFulfilment(externalOrderId: string, externalLineIds: string[]): Promise<void>;
}

export const MARKETPLACE_GATEWAYS = Symbol('MARKETPLACE_GATEWAYS');
export type MarketplaceGateways = Record<Marketplace, MarketplaceGateway>;
