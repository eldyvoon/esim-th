import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { money, sum } from '../common/money';
import { effectivePriceMyr } from '../pricing/pricing-rule';
import { PricingService } from '../pricing/pricing.service';
import { PrismaService } from '../prisma/prisma.service';
import { OrderIngestService } from './order-ingest.service';

const Amount = z.string().regex(/^\d+(\.\d{1,2})?$/, 'MYR amount like "12.34"');

export const WebsiteOrderSchema = z.object({
  orderId: z.string().min(1).max(64),
  buyer: z.object({ email: z.email(), name: z.string().optional() }),
  items: z.array(z.object({ sku: z.string().min(1), quantity: z.number().int().min(1).max(20) })).min(1),
  payment: z.object({ reference: z.string().min(1), amountMyr: Amount, feeMyr: Amount.default('0') }),
});
export type WebsiteOrderInput = z.infer<typeof WebsiteOrderSchema>;

@Injectable()
export class WebsiteOrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pricing: PricingService,
    private readonly ingest: OrderIngestService,
  ) {}

  /**
   * Called by our website after the buyer has paid. Prices come from our database, not the request;
   * the paid amount must match. Re-posting the same orderId returns the existing order.
   */
  async placeOrder(input: WebsiteOrderInput) {
    const key = { channel_externalOrderId: { channel: 'WEBSITE' as const, externalOrderId: input.orderId } };
    if (!(await this.prisma.order.findUnique({ where: key }))) {
      const rule = await this.pricing.getRule();
      const variations = await this.prisma.listingVariation.findMany({
        where: { channel: 'WEBSITE', listingId: { not: null }, sellerSku: { in: input.items.map((i) => i.sku) } },
        include: { product: true },
      });
      const items = input.items.map((item, index) => {
        const v = variations.find((x) => x.sellerSku === item.sku);
        if (!v?.product.onSale) throw new NotFoundException(`SKU ${item.sku} is not on sale`);
        const unitPriceMyr = effectivePriceMyr(v.product.netPriceUsd, v.priceOverrideMyr, rule);
        return { externalLineId: String(index), sellerSku: item.sku, quantity: item.quantity, unitPriceMyr: unitPriceMyr.toFixed(2) };
      });
      const total = money(sum(items.map((i) => money(i.unitPriceMyr).mul(i.quantity))));
      if (!total.eq(input.payment.amountMyr))
        throw new ConflictException(`Paid ${input.payment.amountMyr} MYR but the order totals ${total.toFixed(2)} MYR`);

      await this.ingest.ingest({
        channel: 'WEBSITE',
        externalOrderId: input.orderId,
        channelStatus: 'PAID',
        fulfillable: true,
        cancelled: false,
        placedAt: new Date(),
        buyerEmail: input.buyer.email,
        buyerName: input.buyer.name,
        items,
        payment: { amountMyr: input.payment.amountMyr, feeMyr: input.payment.feeMyr },
        raw: input,
      });
    }
    return this.view(input.orderId);
  }

  /** The buyer's view: QR codes only for eSIMs that are issued and not refunded. */
  async view(externalOrderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { channel_externalOrderId: { channel: 'WEBSITE', externalOrderId } },
      include: {
        items: { include: { variation: { include: { product: true } }, units: { orderBy: { unitIndex: 'asc' } } } },
        refunds: true,
      },
    });
    if (!order) throw new NotFoundException('Order not found');
    return {
      orderId: order.externalOrderId,
      placedAt: order.placedAt,
      totalMyr: order.grossAmountMyr.toFixed(2),
      items: order.items.map((i) => ({
        sku: i.variation.sellerSku,
        name: i.variation.product.name,
        quantity: i.quantity,
        unitPriceMyr: i.unitPriceMyr.toFixed(2),
        esims: i.units.map((u) => {
          const visible = u.status === 'ISSUED' || u.status === 'DELIVERED';
          return { unitId: u.id, status: u.status, iccid: visible ? u.iccid : null, qrCode: visible ? u.qrCode : null };
        }),
      })),
      refunds: order.refunds.map((r) => ({ id: r.id, status: r.status, buyerRefundMyr: r.buyerRefundMyr.toFixed(2) })),
    };
  }
}
