/**
 * Loads data/provider-products.json, creates the pricing config and applies the listing plan
 * for every channel. Idempotent: running it twice leaves the same data.
 */
import 'dotenv/config';
import { buildGateways } from '../src/app.module';
import { loadCatalogueFile } from '../src/catalogue/catalogue-file';
import { CatalogueService } from '../src/catalogue/catalogue.service';
import { AppConfig } from '../src/config/app-config';
import { JobsService } from '../src/jobs/jobs.service';
import { CHANNELS } from '../src/listings/grouping/plan-report';
import { ListingsService } from '../src/listings/listings.service';
import { PricingService } from '../src/pricing/pricing.service';
import { PrismaService } from '../src/prisma/prisma.service';

async function main() {
  const config = AppConfig.fromEnv();
  const prisma = new PrismaService(config);
  const jobs = new JobsService(prisma);
  const pricing = new PricingService(prisma, jobs, buildGateways(config));
  try {
    await prisma.pricingConfig.upsert({
      where: { id: 'default' },
      create: { id: 'default', markup: config.env.DEFAULT_MARKUP, usdToMyr: config.env.DEFAULT_USD_TO_MYR },
      update: {},
    });
    const synced = await new CatalogueService(prisma, jobs).sync(loadCatalogueFile());
    console.log(`Catalogue: ${synced.upserted} products (${synced.offSale} off sale)`);

    const listings = new ListingsService(prisma, pricing);
    for (const channel of CHANNELS) {
      const applied = await listings.applyPlan(channel);
      console.log(`${channel}: ${applied.listings} listings, ${applied.variations} variations`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
