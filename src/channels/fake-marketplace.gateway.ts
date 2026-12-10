import type {
  IncomingOrder,
  IncomingRefund,
  Marketplace,
  MarketplaceGateway,
  PriceTarget,
  RefundRef,
  SettlementLine,
} from './channel-types';

/**
 * Marketplace stand-in for dev (CHANNEL_MODE=fake) and tests. Holds the "platform side" state that
 * the real API would return, records what we pushed, and verifies pushes with the real signature.
 */
export class FakeMarketplaceGateway implements MarketplaceGateway {
  readonly orders = new Map<string, IncomingOrder>();
  readonly refunds = new Map<string, IncomingRefund>();
  private readonly refundVersions = new Map<string, number>();
  readonly settlements = new Map<string, SettlementLine[]>();
  readonly pricePushes: { target: PriceTarget; priceMyr: string }[] = [];
  readonly fulfilled: string[] = [];
  readonly fulfilledLines = new Map<string, string[]>();

  constructor(
    readonly channel: Marketplace,
    private readonly verify: (rawBody: string, authorization: string | undefined) => boolean,
  ) {}

  verifyPush(rawBody: string, authorization: string | undefined): boolean {
    return this.verify(rawBody, authorization);
  }

  fetchOrder(externalOrderId: string): Promise<IncomingOrder> {
    const order = this.orders.get(externalOrderId);
    return order ? Promise.resolve(order) : Promise.reject(new Error(`${this.channel} order ${externalOrderId} not found`));
  }

  fetchRefund(_externalOrderId: string, externalRefundId: string): Promise<IncomingRefund> {
    const refund = this.refunds.get(externalRefundId);
    return refund ? Promise.resolve(refund) : Promise.reject(new Error(`${this.channel} refund ${externalRefundId} not found`));
  }

  listUpdatedRefunds(_since: Date): Promise<RefundRef[]> {
    return Promise.resolve(
      [...this.refunds.values()].map((r) => ({
        externalOrderId: r.externalOrderId,
        externalRefundId: r.externalRefundId,
        updatedAt: this.refundVersions.get(r.externalRefundId) ?? 0,
      })),
    );
  }

  /** Stores a refund as the platform would show it and bumps its update time. */
  putRefund(refund: IncomingRefund): void {
    this.refunds.set(refund.externalRefundId, refund);
    this.refundVersions.set(refund.externalRefundId, (this.refundVersions.get(refund.externalRefundId) ?? 0) + 1);
  }

  fetchSettlement(externalOrderId: string): Promise<SettlementLine[] | null> {
    return Promise.resolve(this.settlements.get(externalOrderId) ?? null);
  }

  updatePrice(target: PriceTarget, priceMyr: string): Promise<void> {
    this.pricePushes.push({ target, priceMyr });
    return Promise.resolve();
  }

  confirmFulfilment(externalOrderId: string, externalLineIds: string[]): Promise<void> {
    this.fulfilled.push(externalOrderId);
    this.fulfilledLines.set(externalOrderId, externalLineIds);
    return Promise.resolve();
  }
}
