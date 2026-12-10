import { z } from 'zod';

/** The parts of the provider API (docs/provider-api.md) this system calls. */
export interface ProviderApi {
  /** POST /eSIMApi/v2/order/create. Asynchronous: the eSIM arrives on the eventType=1 webhook. */
  createOrder(req: CreateOrderRequest): Promise<{ orderNo: string | null }>;
  /** POST /eSIMApi/v2/order/orders. */
  findOrders(query: { orderNo?: string; channelOrderNo?: string; iccid?: string }): Promise<ProviderOrderInfo[]>;
}

export const PROVIDER_API = Symbol('PROVIDER_API');

export interface CreateOrderRequest {
  productCode: string;
  channelOrderNo: string;
  idempotencyKey: string;
}

/** OrderInfo from order/orders (provider-api.md §5.2): the fields we use. */
export const ProviderOrderInfoSchema = z.looseObject({
  orderNo: z.string(),
  channelOrderNo: z.string(),
  productCode: z.string(),
  orderStatus: z.string(),
  profileStatus: z.string().optional(),
  qrCode: z.string().optional(),
  cardInfo: z.looseObject({ iccid: z.string().optional() }).optional(),
  createdTime: z.string().optional(),
});
export type ProviderOrderInfo = z.infer<typeof ProviderOrderInfoSchema>;

/**
 * The provider answered with a business error (code 5000 + subCode, or another non-0000 code).
 * `retryable` says whether a new attempt (new idempotencyKey) may succeed later.
 */
export class ProviderBusinessError extends Error {
  constructor(
    readonly code: string,
    readonly subCode: string,
    message: string,
  ) {
    super(`Provider error ${code}/${subCode}: ${message}`);
  }

  /** subCode 5000 on order/create: "order with this idempotency key still processing". */
  get stillProcessing(): boolean {
    return this.subCode === '5000';
  }
}

/** Timeouts, 2000 (unavailable), 0429 (rate limit), expired tokens: retry the same request. */
export class ProviderTransientError extends Error {}

/**
 * Failure codes (sync subCode or webhook code) where a fresh attempt later can succeed:
 * 5044 no card available, 4010 balance too low (top up), 4000 provider error.
 * Everything else (4001 unknown product, 4009 no price, 4013 not on sale, 5013, 1003) is permanent.
 */
export const RETRYABLE_ISSUE_CODES = new Set(['5044', '4010', '4000']);
