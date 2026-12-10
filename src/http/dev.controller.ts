import { Body, Controller, ForbiddenException, HttpCode, Inject, Post } from '@nestjs/common';
import { MARKETPLACE_GATEWAYS, type MarketplaceGateways } from '../channels/channel-types';
import { FakeMarketplaceGateway } from '../channels/fake-marketplace.gateway';
import { mapShopeeOrder, shopeePushSignature } from '../channels/shopee/shopee.gateway';
import { AppConfig } from '../config/app-config';
import { FakeProviderClient } from '../provider/fake-provider.client';
import { PROVIDER_API, type ProviderApi } from '../provider/provider-api';

/**
 * Local-demo helpers, only when the provider and channels are fakes. They play the other side
 * (provider / Shopee) and call our real webhook endpoints with correctly signed requests.
 */
@Controller('dev')
export class DevController {
  constructor(
    private readonly config: AppConfig,
    @Inject(PROVIDER_API) private readonly provider: ProviderApi,
    @Inject(MARKETPLACE_GATEWAYS) private readonly gateways: MarketplaceGateways,
  ) {}

  /** The fake provider issues every eSIM it was asked for and sends the eventType=1 webhooks. */
  @Post('provider/issue-pending')
  @HttpCode(200)
  async issuePending() {
    const fake = this.fakeProvider();
    const results = [];
    for (const order of fake.orders.values()) {
      if (order.qrCode || order.orderStatus === 'FAILED') continue;
      const res = await this.post('/webhooks/provider', JSON.stringify(fake.issue(order.orderNo)));
      results.push({ orderNo: order.orderNo, status: res.status });
    }
    return results;
  }

  /** Puts a Shopee order (get_order_detail shape) on the fake platform and sends the code-3 push. */
  @Post('shopee/orders')
  @HttpCode(200)
  async shopeeOrder(@Body() detail: unknown) {
    const shopee = this.gateways.SHOPEE;
    if (!(shopee instanceof FakeMarketplaceGateway)) throw new ForbiddenException('CHANNEL_MODE is not fake');
    const order = mapShopeeOrder(detail);
    shopee.orders.set(order.externalOrderId, order);
    const body = JSON.stringify({
      code: 3,
      shop_id: this.config.env.SHOPEE_SHOP_ID,
      timestamp: Math.floor(Date.now() / 1000),
      data: { ordersn: order.externalOrderId, status: order.channelStatus, update_time: Math.floor(Date.now() / 1000) },
    });
    const auth = shopeePushSignature(this.config.env.SHOPEE_PUSH_URL, body, this.config.env.SHOPEE_PARTNER_KEY);
    return { status: (await this.post('/webhooks/shopee', body, auth)).status };
  }

  private fakeProvider(): FakeProviderClient {
    if (!(this.provider instanceof FakeProviderClient)) throw new ForbiddenException('PROVIDER_MODE is not fake');
    return this.provider;
  }

  private post(path: string, body: string, authorization?: string) {
    return fetch(`http://localhost:${this.config.env.PORT}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(authorization ? { Authorization: authorization } : {}) },
      body,
    });
  }
}
