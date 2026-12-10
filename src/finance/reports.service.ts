import { Injectable } from '@nestjs/common';
import type { Channel } from '../generated/prisma/enums';
import { Decimal, money, ZERO } from '../common/money';
import { ProfitService } from './profit.service';

/** Malaysia time (UTC+8, no DST): "day" in the report is the shop's business day. */
const MYT_OFFSET_MS = 8 * 3600_000;

export interface DailyProfitRow {
  day: string;
  channel: Channel;
  destination: string;
  orders: number;
  esimsSold: number;
  esimsRefunded: number;
  refundRatePct: string;
  revenueMyr: string;
  esimCostMyr: string;
  providerCreditMyr: string;
  profitMyr: string;
  marginPct: string;
  /** Orders whose marketplace revenue is still an estimate (not settled). */
  unsettledOrders: number;
}

function mytDay(d: Date): string {
  return new Date(d.getTime() + MYT_OFFSET_MS).toISOString().slice(0, 10);
}

export function mytDayStart(day: string): Date {
  return new Date(new Date(`${day}T00:00:00Z`).getTime() - MYT_OFFSET_MS);
}

@Injectable()
export class ReportsService {
  constructor(private readonly profits: ProfitService) {}

  /**
   * Profit and refund rate per day × channel × destination. Order revenue is split across the
   * order's items by post-refund retained share (via allocate); eSIM cost and credits are per item.
   */
  async dailyProfit(fromDay: string, toDay: string): Promise<DailyProfitRow[]> {
    const end = new Date(mytDayStart(toDay).getTime() + 24 * 3600_000);
    const orders = await this.profits.forOrdersPlacedBetween(mytDayStart(fromDay), end);

    type Acc = { orders: Set<string>; unsettled: Set<string>; sold: number; refunded: number; revenue: Decimal; cost: Decimal; credit: Decimal };
    const rows = new Map<string, Acc & { day: string; channel: Channel; destination: string }>();
    for (const { placedAt, profit } of orders) {
      for (const item of profit.items) {
        const day = mytDay(placedAt);
        const key = `${day}|${profit.channel}|${item.destinationCode}`;
        const row =
          rows.get(key) ??
          { day, channel: profit.channel, destination: item.destinationCode, orders: new Set(), unsettled: new Set(), sold: 0, refunded: 0, revenue: ZERO, cost: ZERO, credit: ZERO };
        row.orders.add(profit.orderId);
        if (!profit.revenue.settled) row.unsettled.add(profit.orderId);
        row.sold += item.units;
        row.refunded += item.refundedUnits;
        row.revenue = row.revenue.add(item.revenueMyr);
        row.cost = row.cost.add(item.esimCostMyr);
        row.credit = row.credit.add(item.providerCreditMyr);
        rows.set(key, row);
      }
    }

    return [...rows.values()]
      .sort((a, b) => a.day.localeCompare(b.day) || a.channel.localeCompare(b.channel) || a.destination.localeCompare(b.destination))
      .map((r) => {
        const profit = r.revenue.sub(r.cost).add(r.credit);
        return {
          day: r.day,
          channel: r.channel,
          destination: r.destination,
          orders: r.orders.size,
          esimsSold: r.sold,
          esimsRefunded: r.refunded,
          refundRatePct: r.sold ? ((r.refunded / r.sold) * 100).toFixed(1) : '0.0',
          revenueMyr: money(r.revenue).toFixed(2),
          esimCostMyr: money(r.cost).toFixed(2),
          providerCreditMyr: money(r.credit).toFixed(2),
          profitMyr: money(profit).toFixed(2),
          marginPct: r.revenue.isZero() ? '0.0' : profit.div(r.revenue).mul(100).toFixed(1),
          unsettledOrders: r.unsettled.size,
        };
      });
  }
}
