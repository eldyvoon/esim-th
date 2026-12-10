import type { Channel, PurchaseStatus, ProviderCreditStatus, RefundStatus, TransactionSource } from '../generated/prisma/enums';
import { Decimal, money, sum, usdToMyr, ZERO } from '../common/money';
import { allocate } from '../orders/refund.service';

/** The slice of an order (with relations) that profit is computed from. */
export interface OrderForProfit {
  id: string;
  channel: Channel;
  grossAmountMyr: Decimal;
  items: {
    id: string;
    destinationCode: string;
    quantity: number;
    unitPriceMyr: Decimal;
    /** Set when the channel cancelled this line before fulfilment (Lazada per-item cancel). */
    cancelledAt: Date | null;
    units: {
      id: string;
      purchases: { status: PurchaseStatus; costUsd: Decimal; usdToMyr: Decimal }[];
    }[];
  }[];
  refunds: {
    status: RefundStatus;
    buyerRefundMyr: Decimal;
    lines: {
      unitId: string;
      buyerRefundMyr: Decimal;
      providerCreditStatus: ProviderCreditStatus;
      providerCreditUsd: Decimal | null;
      providerCreditUsdToMyr: Decimal | null;
    }[];
  }[];
  transactions: { source: TransactionSource; type: string; amountMyr: Decimal }[];
}

export type RevenueSource = TransactionSource | 'ESTIMATE';

export interface ItemProfit {
  orderItemId: string;
  destinationCode: string;
  units: number;
  refundedUnits: number;
  revenueMyr: Decimal;
  esimCostMyr: Decimal;
  providerCreditMyr: Decimal;
  profitMyr: Decimal;
}

export interface OrderProfit {
  orderId: string;
  channel: Channel;
  currency: 'MYR';
  revenue: {
    amountMyr: Decimal;
    source: RevenueSource;
    /** False while a marketplace has not settled: amount = (gross − buyer refunds) × (1 − estimated fee rate). */
    settled: boolean;
    explanation: string;
  };
  grossMyr: Decimal;
  buyerRefundsMyr: Decimal;
  esimCost: { usd: Decimal; myr: Decimal; esims: number };
  providerCredits: { usd: Decimal; myr: Decimal; pendingClaims: number };
  profitMyr: Decimal;
  items: ItemProfit[];
}

const SOURCE_EXPLANATION: Record<TransactionSource, string> = {
  WEBSITE_PAYMENT: 'Website: amount captured by our payment gateway, minus its fee, minus refunds we paid out.',
  SHOPEE_ESCROW: 'Shopee v2.payment.get_escrow_detail order_income.escrow_amount (net of commission, fees and buyer refunds).',
  LAZADA_FINANCE: 'Sum of Lazada /finance/transaction/details/get lines for the order (item price, fees, commission, refunds).',
};

/**
 * Profit = what reached our account for the order − what the eSIMs cost us + what the provider
 * credited back on refunds. Costs use the USD→MYR rate snapshotted on each purchase; credits use
 * the rate recorded with the credit.
 */
export function computeOrderProfit(order: OrderForProfit, estimatedFeeRate: Decimal): OrderProfit {
  const approved = order.refunds.filter((r) => r.status === 'APPROVED');
  const buyerRefundsMyr = money(sum(approved.map((r) => r.buyerRefundMyr)));
  const lines = approved.flatMap((r) => r.lines);
  const credits = lines.flatMap((l) =>
    l.providerCreditStatus === 'RECORDED' && l.providerCreditUsd && l.providerCreditUsdToMyr
      ? [{ unitId: l.unitId, usd: l.providerCreditUsd, myr: usdToMyr(l.providerCreditUsd, l.providerCreditUsdToMyr) }]
      : [],
  );

  let revenue: OrderProfit['revenue'];
  const [firstTransaction] = order.transactions;
  if (firstTransaction) {
    const { source } = firstTransaction;
    revenue = { amountMyr: money(sum(order.transactions.map((t) => t.amountMyr))), source, settled: true, explanation: SOURCE_EXPLANATION[source] };
  } else {
    const rate = order.channel === 'WEBSITE' ? ZERO : estimatedFeeRate;
    // Platforms usually refund commission on cancelled/refunded lines, so estimate from retained
    // gross rather than charging the full fee on money that already went back to the buyer.
    revenue = {
      amountMyr: money(Decimal.max(ZERO, order.grossAmountMyr.sub(buyerRefundsMyr)).mul(new Decimal(1).sub(rate))),
      source: 'ESTIMATE',
      settled: false,
      explanation: `Not settled yet: (gross − buyer refunds) × (1 − ${rate.toString()} estimated fees).`,
    };
  }

  // Revenue is split by what each item kept after its own refunds, so a refunded item does not
  // carry revenue it gave back. Pre-cancelled lines (no eSIMs bought) contribute nothing.
  // Fully refunded orders fall back to the gross share of live lines. allocate() puts rounding
  // on the last positive weight so the item revenues sum to the order revenue.
  const unitIdsOf = (item: OrderForProfit['items'][number]) => new Set(item.units.map((u) => u.id));
  const soldQty = (item: OrderForProfit['items'][number]) => (item.cancelledAt ? 0 : item.quantity);
  const netOf = (item: OrderForProfit['items'][number]) => {
    if (item.cancelledAt) return ZERO;
    const ids = unitIdsOf(item);
    const refunded = sum(lines.filter((l) => ids.has(l.unitId)).map((l) => l.buyerRefundMyr));
    return Decimal.max(ZERO, item.unitPriceMyr.mul(item.quantity).sub(refunded));
  };
  const totalNet = sum(order.items.map(netOf));
  const weightOf = (item: OrderForProfit['items'][number]): Decimal => {
    if (item.cancelledAt) return ZERO;
    if (totalNet.gt(0)) return netOf(item);
    if (order.grossAmountMyr.gt(0)) return item.unitPriceMyr.mul(item.quantity);
    return new Decimal(1);
  };
  const weighted = order.items.flatMap((item) => {
    const weight = weightOf(item);
    return weight.gt(0) ? [{ id: item.id, weight }] : [];
  });
  const shares = allocate(revenue.amountMyr, weighted.map((item) => item.weight));
  const revenueByItem = new Map<string, Decimal>();
  for (let i = 0; i < weighted.length; i++) {
    const item = weighted[i];
    const share = shares[i];
    if (item && share) revenueByItem.set(item.id, share);
  }

  const items: ItemProfit[] = order.items.map((item) => {
    const unitIds = unitIdsOf(item);
    const issued = item.units.flatMap((u) => u.purchases.filter((p) => p.status === 'ISSUED'));
    const esimCostMyr = sum(issued.map((p) => usdToMyr(p.costUsd, p.usdToMyr)));
    const providerCreditMyr = sum(credits.filter((c) => unitIds.has(c.unitId)).map((c) => c.myr));
    const revenueMyr = revenueByItem.get(item.id) ?? ZERO;
    return {
      orderItemId: item.id,
      destinationCode: item.destinationCode,
      units: soldQty(item),
      refundedUnits: lines.filter((l) => unitIds.has(l.unitId)).length,
      revenueMyr,
      esimCostMyr,
      providerCreditMyr,
      profitMyr: revenueMyr.sub(esimCostMyr).add(providerCreditMyr),
    };
  });

  const purchases = order.items.flatMap((i) => i.units.flatMap((u) => u.purchases.filter((p) => p.status === 'ISSUED')));
  const esimCost = {
    usd: sum(purchases.map((p) => p.costUsd)),
    myr: sum(purchases.map((p) => usdToMyr(p.costUsd, p.usdToMyr))),
    esims: purchases.length,
  };
  const providerCredits = {
    usd: sum(credits.map((c) => c.usd)),
    myr: sum(credits.map((c) => c.myr)),
    pendingClaims: lines.filter((l) => l.providerCreditStatus === 'PENDING').length,
  };

  return {
    orderId: order.id,
    channel: order.channel,
    currency: 'MYR',
    revenue,
    grossMyr: order.grossAmountMyr,
    buyerRefundsMyr,
    esimCost,
    providerCredits,
    profitMyr: revenue.amountMyr.sub(esimCost.myr).add(providerCredits.myr),
    items,
  };
}
