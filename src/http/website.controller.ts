import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import { parse } from '../common/parse';
import { RefundService } from '../orders/refund.service';
import { WebsiteOrderSchema, WebsiteOrdersService } from '../orders/website-orders.service';

const RefundRequestSchema = z.object({
  requestId: z.string().min(1).max(64),
  unitIds: z.array(z.string()).min(1),
  reason: z.string().max(500).optional(),
});

/** Called by our own website (server to server). */
@Controller('website')
export class WebsiteController {
  constructor(
    private readonly orders: WebsiteOrdersService,
    private readonly refunds: RefundService,
  ) {}

  @Post('orders')
  @HttpCode(200)
  placeOrder(@Body() body: unknown) {
    return this.orders.placeOrder(parse(WebsiteOrderSchema, body));
  }

  @Get('orders/:orderId')
  getOrder(@Param('orderId') orderId: string) {
    return this.orders.view(orderId);
  }

  @Post('orders/:orderId/refund-requests')
  @HttpCode(200)
  requestRefund(@Param('orderId') orderId: string, @Body() body: unknown) {
    return this.refunds.requestWebsiteRefund(orderId, parse(RefundRequestSchema, body));
  }
}
