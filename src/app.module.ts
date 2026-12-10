import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { CatalogueService } from './catalogue/catalogue.service';
import { MARKETPLACE_GATEWAYS, type MarketplaceGateways } from './channels/channel-types';
import { ESIM_DELIVERY, RecordingEsimDelivery } from './channels/esim-delivery';
import { FakeMarketplaceGateway } from './channels/fake-marketplace.gateway';
import { safeEqualHex } from './channels/hmac';
import { LazadaHttpGateway, lazadaPushSignature } from './channels/lazada/lazada.gateway';
import { MarketplacePoller } from './channels/marketplace-poller';
import { ShopeeHttpGateway, shopeePushSignature } from './channels/shopee/shopee.gateway';
import { AppConfig } from './config/app-config';
import { ProfitService } from './finance/profit.service';
import { ReportsService } from './finance/reports.service';
import { AdminController } from './http/admin.controller';
import { DecimalJsonInterceptor } from './http/decimal-json.interceptor';
import { DevController } from './http/dev.controller';
import { WebhooksController } from './http/webhooks.controller';
import { WebsiteController } from './http/website.controller';
import { JobsService } from './jobs/jobs.service';
import { JobsWorker } from './jobs/jobs.worker';
import { ListingsService } from './listings/listings.service';
import { FulfilmentService } from './orders/fulfilment.service';
import { MarketplaceSyncService } from './orders/marketplace-sync.service';
import { OrderIngestService } from './orders/order-ingest.service';
import { RefundService } from './orders/refund.service';
import { WebsiteOrdersService } from './orders/website-orders.service';
import { PricingService } from './pricing/pricing.service';
import { PrismaService } from './prisma/prisma.service';
import { FakeProviderClient } from './provider/fake-provider.client';
import { HttpProviderClient } from './provider/http-provider.client';
import { PROVIDER_API } from './provider/provider-api';

export function buildGateways({ env }: AppConfig): MarketplaceGateways {
  if (env.CHANNEL_MODE === 'http') {
    return {
      SHOPEE: new ShopeeHttpGateway({
        baseUrl: env.SHOPEE_BASE_URL,
        partnerId: env.SHOPEE_PARTNER_ID,
        partnerKey: env.SHOPEE_PARTNER_KEY,
        shopId: env.SHOPEE_SHOP_ID,
        accessToken: env.SHOPEE_ACCESS_TOKEN,
        pushUrl: env.SHOPEE_PUSH_URL,
      }),
      LAZADA: new LazadaHttpGateway({
        baseUrl: env.LAZADA_BASE_URL,
        appKey: env.LAZADA_APP_KEY,
        appSecret: env.LAZADA_APP_SECRET,
        accessToken: env.LAZADA_ACCESS_TOKEN,
      }),
    };
  }
  return {
    SHOPEE: new FakeMarketplaceGateway('SHOPEE', (raw, auth) =>
      safeEqualHex(shopeePushSignature(env.SHOPEE_PUSH_URL, raw, env.SHOPEE_PARTNER_KEY), auth),
    ),
    LAZADA: new FakeMarketplaceGateway('LAZADA', (raw, auth) =>
      safeEqualHex(lazadaPushSignature(env.LAZADA_APP_KEY, raw, env.LAZADA_APP_SECRET), auth),
    ),
  };
}

// Opt-in only (default off). Do not key this off PROVIDER_MODE — a local fake provider must not
// expose dig-helpers just because CHANNEL_MODE is still fake.
const devControllers = process.env.ENABLE_DEV_ENDPOINTS === 'true' ? [DevController] : [];

@Module({
  controllers: [WebsiteController, WebhooksController, AdminController, ...devControllers],
  providers: [
    { provide: AppConfig, useFactory: () => AppConfig.fromEnv() },
    { provide: APP_INTERCEPTOR, useClass: DecimalJsonInterceptor },
    PrismaService,
    JobsService,
    JobsWorker,
    {
      provide: PROVIDER_API,
      inject: [AppConfig],
      useFactory: ({ env }: AppConfig) =>
        env.PROVIDER_MODE === 'http'
          ? new HttpProviderClient({ baseUrl: env.PROVIDER_BASE_URL, accountId: env.PROVIDER_ACCOUNT_ID, secret: env.PROVIDER_SECRET })
          : new FakeProviderClient(env.PROVIDER_WEBHOOK_SECRET),
    },
    { provide: MARKETPLACE_GATEWAYS, inject: [AppConfig], useFactory: buildGateways },
    { provide: ESIM_DELIVERY, useFactory: () => new RecordingEsimDelivery() },
    CatalogueService,
    PricingService,
    ListingsService,
    OrderIngestService,
    FulfilmentService,
    RefundService,
    MarketplaceSyncService,
    MarketplacePoller,
    WebsiteOrdersService,
    ProfitService,
    ReportsService,
  ],
})
export class AppModule {}
