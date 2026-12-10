import { randomUUID } from 'node:crypto';
import { CreateOrderRequest, ProviderApi, ProviderBusinessError, ProviderOrderInfo, ProviderTransientError } from './provider-api';
import { signProviderPayload } from './provider-signature';

interface FakeOrder extends ProviderOrderInfo {
  idempotencyKey: string;
}

/**
 * In-memory provider used in dev (PROVIDER_MODE=fake) and tests. Like the real one it dedupes on
 * idempotencyKey, and it builds correctly signed webhooks so flows can be driven end to end.
 */
export class FakeProviderClient implements ProviderApi {
  readonly orders = new Map<string, FakeOrder>();
  /** Every create call, including retries. */
  readonly createCalls: CreateOrderRequest[] = [];
  /** Queue of failures the next create calls throw, e.g. a timeout or a 5000/4010. */
  readonly nextCreateFailures: Error[] = [];

  constructor(private readonly webhookSecret: string) {}

  createOrder(req: CreateOrderRequest): Promise<{ orderNo: string | null }> {
    this.createCalls.push(req);
    const failure = this.nextCreateFailures.shift();
    if (failure) return Promise.reject(failure);
    const existing = [...this.orders.values()].find((o) => o.idempotencyKey === req.idempotencyKey);
    if (existing) return Promise.resolve({ orderNo: existing.orderNo });
    const orderNo = `PV${Date.now()}${String(this.orders.size).padStart(4, '0')}`;
    this.orders.set(orderNo, {
      orderNo,
      channelOrderNo: req.channelOrderNo,
      productCode: req.productCode,
      orderStatus: 'NOTACTIVE',
      idempotencyKey: req.idempotencyKey,
    });
    return Promise.resolve({ orderNo });
  }

  findOrders(query: { orderNo?: string; channelOrderNo?: string; iccid?: string }): Promise<ProviderOrderInfo[]> {
    return Promise.resolve(
      [...this.orders.values()].filter(
        (o) =>
          (query.orderNo !== undefined && o.orderNo === query.orderNo) ||
          (query.channelOrderNo !== undefined && o.channelOrderNo === query.channelOrderNo) ||
          (query.iccid !== undefined && o.cardInfo?.iccid === query.iccid),
      ),
    );
  }

  /** Marks an order issued and returns the signed eventType=1 webhook the provider would send. */
  issue(orderNo: string): Record<string, unknown> {
    const order = this.mustGet(orderNo);
    const n = randomUUID().replace(/\D/g, '').padEnd(12, '0').slice(0, 12);
    order.cardInfo = { iccid: `8985${n}0000` };
    order.qrCode = `LPA:1$rsp.provider.example$${randomUUID().replace(/-/g, '').toUpperCase()}`;
    return this.signed({
      code: '0000',
      msg: 'success',
      timestamp: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
      data: {
        eventType: 1,
        businessType: 'ESIM',
        idempotencyKey: order.idempotencyKey,
        orderInfo: {
          orderNo,
          channelOrderNo: order.channelOrderNo,
          iccid: order.cardInfo.iccid,
          qrCode: order.qrCode,
          orderType: 'MULTIPLEMONTHS_AUTO',
        },
      },
    });
  }

  /** The signed eventType=1 webhook for a failed issue (e.g. 5044 no card available). */
  failIssue(orderNo: string, code: string, msg = 'failed'): Record<string, unknown> {
    const order = this.mustGet(orderNo);
    order.orderStatus = 'FAILED';
    return this.signed({
      code,
      msg,
      timestamp: new Date().toISOString(),
      data: {
        eventType: 1,
        businessType: 'ESIM',
        idempotencyKey: order.idempotencyKey,
        orderInfo: { orderNo, channelOrderNo: order.channelOrderNo },
      },
    });
  }

  /** The signed eventType=4 webhook (profile state changed). */
  profileChanged(iccid: string, state: string, at = new Date()): Record<string, unknown> {
    return this.signed({
      code: '0000',
      msg: 'success',
      timestamp: at.toISOString(),
      data: {
        eventType: 4,
        businessType: 'ESIM',
        data: [{ iccid, state, updateTime: at.toISOString() }],
      },
    });
  }

  /** The signed eventType=5 webhook (order status changed). */
  statusChanged(orderNo: string, orderStatus: string, at = new Date()): Record<string, unknown> {
    const order = this.mustGet(orderNo);
    order.orderStatus = orderStatus;
    return this.signed({
      code: '0000',
      msg: 'success',
      timestamp: at.toISOString(),
      data: {
        eventType: 5,
        businessType: 'ESIM',
        data: [
          {
            orderNo,
            channelOrderNo: order.channelOrderNo,
            iccid: order.cardInfo?.iccid,
            orderStatus,
            statusChangeTime: at.toISOString(),
          },
        ],
      },
    });
  }

  byChannelOrderNo(channelOrderNo: string): FakeOrder {
    const order = [...this.orders.values()].find((o) => o.channelOrderNo === channelOrderNo);
    if (!order) throw new Error(`No fake provider order for ${channelOrderNo}`);
    return order;
  }

  static timeout(): Error {
    return new ProviderTransientError('network: timeout');
  }

  static businessError(subCode: string): Error {
    return new ProviderBusinessError('5000', subCode, 'business error');
  }

  private mustGet(orderNo: string): FakeOrder {
    const order = this.orders.get(orderNo);
    if (!order) throw new Error(`No fake provider order ${orderNo}`);
    return order;
  }

  private signed(body: Record<string, unknown>): Record<string, unknown> {
    return { ...body, sign: signProviderPayload(body, this.webhookSecret) };
  }
}
