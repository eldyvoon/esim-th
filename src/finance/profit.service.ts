import { Injectable, NotFoundException } from '@nestjs/common';
import type { Channel } from '../generated/prisma/enums';
import { Prisma } from '../generated/prisma/client';
import { Decimal } from '../common/money';
import { AppConfig } from '../config/app-config';
import { PrismaService } from '../prisma/prisma.service';
import { computeOrderProfit, OrderForProfit, OrderProfit } from './order-profit';

const ORDER_FOR_PROFIT = {
  items: {
    include: {
      variation: { select: { product: { select: { destinationCode: true } } } },
      units: { select: { id: true, purchases: { select: { status: true, costUsd: true, usdToMyr: true } } } },
    },
  },
  refunds: { include: { lines: true } },
  transactions: true,
} satisfies Prisma.OrderInclude;

type LoadedOrder = Prisma.OrderGetPayload<{ include: typeof ORDER_FOR_PROFIT }>;

@Injectable()
export class ProfitService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
  ) {}

  estimatedFeeRate(channel: Channel): Decimal {
    if (channel === 'SHOPEE') return new Decimal(this.config.env.SHOPEE_ESTIMATED_FEE_RATE);
    if (channel === 'LAZADA') return new Decimal(this.config.env.LAZADA_ESTIMATED_FEE_RATE);
    return new Decimal(0);
  }

  async forOrder(orderId: string): Promise<OrderProfit> {
    const order = await this.prisma.order.findUnique({ where: { id: orderId }, include: ORDER_FOR_PROFIT });
    if (!order) throw new NotFoundException('Order not found');
    return this.compute(order);
  }

  async forOrdersPlacedBetween(from: Date, to: Date): Promise<{ placedAt: Date; profit: OrderProfit }[]> {
    const orders = await this.prisma.order.findMany({
      where: { placedAt: { gte: from, lt: to } },
      include: ORDER_FOR_PROFIT,
      orderBy: { placedAt: 'asc' },
    });
    return orders.map((o) => ({ placedAt: o.placedAt, profit: this.compute(o) }));
  }

  private compute(order: LoadedOrder): OrderProfit {
    const input: OrderForProfit = {
      ...order,
      items: order.items.map((i) => ({ ...i, destinationCode: i.variation.product.destinationCode })),
    };
    return computeOrderProfit(input, this.estimatedFeeRate(order.channel));
  }
}
