import { Decimal } from '../common/money';
import { computeOrderProfit, OrderForProfit } from './order-profit';

const d = (v: string) => new Decimal(v);
const issued = (costUsd: string) => ({ status: 'ISSUED' as const, costUsd: d(costUsd), usdToMyr: d('4') });

function order(overrides: Partial<OrderForProfit>): OrderForProfit {
  return {
    id: 'o1',
    channel: 'SHOPEE',
    grossAmountMyr: d('60.00'),
    items: [
      {
        id: 'i1',
        destinationCode: 'TH',
        quantity: 3,
        unitPriceMyr: d('20.00'),
        cancelledAt: null,
        units: [
          { id: 'u1', purchases: [issued('3.00')] },
          { id: 'u2', purchases: [issued('3.00')] },
          { id: 'u3', purchases: [{ status: 'FAILED', costUsd: d('3.00'), usdToMyr: d('4') }, issued('3.00')] },
        ],
      },
    ],
    refunds: [],
    transactions: [],
    ...overrides,
  };
}

describe('order profit', () => {
  it('estimates an unsettled Shopee order from the gross and the estimated fee rate', () => {
    const p = computeOrderProfit(order({}), d('0.15'));
    expect(p.revenue).toMatchObject({ source: 'ESTIMATE', settled: false });
    expect(p.revenue.amountMyr.toFixed(2)).toBe('51.00');
    expect(p.esimCost.myr.toFixed(2)).toBe('36.00'); // 3 issued × 3.00 USD × 4; the failed attempt costs nothing
    expect(p.profitMyr.toFixed(2)).toBe('15.00');
  });

  it('estimates unsettled revenue from retained gross so refunded commission is not charged twice', () => {
    const p = computeOrderProfit(
      order({
        refunds: [
          {
            status: 'APPROVED',
            buyerRefundMyr: d('20.00'),
            lines: [
              {
                unitId: 'u1',
                buyerRefundMyr: d('20.00'),
                providerCreditStatus: 'PENDING',
                providerCreditUsd: null,
                providerCreditUsdToMyr: null,
              },
            ],
          },
        ],
      }),
      d('0.15'),
    );
    // (60 − 20) × 0.85 = 34.00; the old formula was 60 × 0.85 − 20 = 31.00
    expect(p.revenue.amountMyr.toFixed(2)).toBe('34.00');
  });

  it('uses Shopee escrow once settled, which already includes the refund; adds the provider credit', () => {
    const p = computeOrderProfit(
      order({
        transactions: [{ source: 'SHOPEE_ESCROW', type: 'ESCROW_AMOUNT', amountMyr: d('34.00') }],
        refunds: [
          {
            status: 'APPROVED',
            buyerRefundMyr: d('20.00'),
            lines: [{ unitId: 'u3', buyerRefundMyr: d('20.00'), providerCreditStatus: 'RECORDED', providerCreditUsd: d('3.00'), providerCreditUsdToMyr: d('4.1') }],
          },
        ],
      }),
      d('0.15'),
    );
    expect(p.revenue).toMatchObject({ source: 'SHOPEE_ESCROW', settled: true });
    expect(p.revenue.amountMyr.toFixed(2)).toBe('34.00');
    expect(p.buyerRefundsMyr.toFixed(2)).toBe('20.00');
    expect(p.providerCredits.myr.toFixed(2)).toBe('12.30'); // at the rate recorded with the credit
    expect(p.profitMyr.toFixed(2)).toBe('10.30'); // 34 − 36 + 12.30
    expect(p.items[0]).toMatchObject({ refundedUnits: 1 });
  });

  it('splits settled revenue by what each item kept, so a refunded item carries none of it', () => {
    const p = computeOrderProfit(
      order({
        grossAmountMyr: d('40.00'),
        items: [
          { id: 'th', destinationCode: 'TH', quantity: 1, unitPriceMyr: d('20.00'), cancelledAt: null, units: [{ id: 'u-th', purchases: [issued('3.00')] }] },
          { id: 'cn', destinationCode: 'CN', quantity: 1, unitPriceMyr: d('20.00'), cancelledAt: null, units: [{ id: 'u-cn', purchases: [issued('3.00')] }] },
        ],
        transactions: [{ source: 'SHOPEE_ESCROW', type: 'ESCROW_AMOUNT', amountMyr: d('17.00') }],
        refunds: [
          {
            status: 'APPROVED',
            buyerRefundMyr: d('20.00'),
            lines: [{ unitId: 'u-th', buyerRefundMyr: d('20.00'), providerCreditStatus: 'PENDING', providerCreditUsd: null, providerCreditUsdToMyr: null }],
          },
        ],
      }),
      d('0.15'),
    );
    expect(p.items.map((i) => [i.destinationCode, i.revenueMyr.toFixed(2), i.refundedUnits])).toEqual([
      ['TH', '0.00', 1],
      ['CN', '17.00', 0],
    ]);
  });

  it('splits revenue so the item amounts sum to the order, and a cancelled line takes none of the remainder', () => {
    const live = (n: number) => ({
      id: `i${n}`,
      destinationCode: 'TH',
      quantity: 1,
      unitPriceMyr: d('10.00'),
      cancelledAt: null,
      units: [{ id: `u${n}`, purchases: [issued('1.00')] }],
    });
    const p = computeOrderProfit(
      order({
        grossAmountMyr: d('40.00'),
        items: [
          live(1),
          live(2),
          live(3),
          {
            id: 'gone',
            destinationCode: 'CN',
            quantity: 1,
            unitPriceMyr: d('10.00'),
            cancelledAt: new Date('2026-01-01T00:00:00Z'),
            units: [],
          },
        ],
        transactions: [{ source: 'SHOPEE_ESCROW', type: 'ESCROW_AMOUNT', amountMyr: d('10.00') }],
      }),
      d('0.15'),
    );
    expect(p.items.map((i) => i.revenueMyr.toFixed(2))).toEqual(['3.33', '3.33', '3.34', '0.00']);
    expect(p.items.reduce((total, i) => total.add(i.revenueMyr), d('0')).toFixed(2)).toBe('10.00');
  });

  it('website: sale − gateway fee − refund paid out, from our own payment transactions', () => {
    const p = computeOrderProfit(
      order({
        channel: 'WEBSITE',
        transactions: [
          { source: 'WEBSITE_PAYMENT', type: 'SALE', amountMyr: d('60.00') },
          { source: 'WEBSITE_PAYMENT', type: 'PAYMENT_FEE', amountMyr: d('-1.80') },
          { source: 'WEBSITE_PAYMENT', type: 'REFUND', amountMyr: d('-20.00') },
        ],
        refunds: [
          { status: 'APPROVED', buyerRefundMyr: d('20.00'), lines: [{ unitId: 'u1', buyerRefundMyr: d('20.00'), providerCreditStatus: 'PENDING', providerCreditUsd: null, providerCreditUsdToMyr: null }] },
        ],
      }),
      d('0.15'),
    );
    expect(p.revenue.amountMyr.toFixed(2)).toBe('38.20');
    expect(p.providerCredits.pendingClaims).toBe(1);
    expect(p.profitMyr.toFixed(2)).toBe('2.20');
  });
});
