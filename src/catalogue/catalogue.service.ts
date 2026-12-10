import { Injectable } from '@nestjs/common';
import { JOBS, JobsService } from '../jobs/jobs.service';
import { toJsonInput } from '../common/json';
import { PrismaService } from '../prisma/prisma.service';
import type { CatalogueProduct } from './provider-product';

@Injectable()
export class CatalogueService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobsService,
  ) {}

  /**
   * Mirrors the provider catalogue (products/list, which has no change feed, so it is polled).
   * Products missing from the list go off sale. Cost changes re-push default-priced marketplace SKUs.
   */
  async sync(products: CatalogueProduct[]): Promise<{ upserted: number; offSale: number; costChanged: number }> {
    return this.prisma.$transaction(
      async (tx) => {
        const destinations = new Map(products.map((p) => [p.destination.code, p.destination]));
        for (const d of destinations.values()) {
          await tx.destination.upsert({
            where: { code: d.code },
            create: { code: d.code, name: d.name, countryCodes: d.countryCodes },
            update: { name: d.name, countryCodes: d.countryCodes },
          });
        }

        const before = new Map(
          (await tx.providerProduct.findMany({ select: { productCode: true, netPriceUsd: true } })).map((p) => [
            p.productCode,
            p.netPriceUsd,
          ]),
        );
        const costChanged: string[] = [];
        for (const p of products) {
          const data = {
            name: p.name,
            type: p.type,
            destinationCode: p.destination.code,
            netPriceUsd: p.netPriceUsd,
            usageDays: p.usageDays,
            validityDays: p.validityDays,
            dataMb: p.dataMb,
            dataLabel: p.dataLabel,
            activeType: p.activeType,
            ruleDesc: p.ruleDesc,
            onSale: true,
            providerModifiedAt: p.providerModifiedAt,
            raw: toJsonInput(p),
          };
          await tx.providerProduct.upsert({
            where: { productCode: p.productCode },
            create: { productCode: p.productCode, ...data },
            update: data,
          });
          const old = before.get(p.productCode);
          if (old && !old.eq(p.netPriceUsd)) costChanged.push(p.productCode);
        }

        const offSale = await tx.providerProduct.updateMany({
          where: { productCode: { notIn: products.map((p) => p.productCode) }, onSale: true },
          data: { onSale: false },
        });

        const repush = await tx.listingVariation.findMany({
          where: { productCode: { in: costChanged }, channel: { not: 'WEBSITE' }, priceOverrideMyr: null },
          select: { id: true },
        });
        await this.jobs.enqueueMany(
          tx,
          JOBS.channelPushPrice,
          repush.map((v) => ({ variationId: v.id })),
        );

        return { upserted: products.length, offSale: offSale.count, costChanged: costChanged.length };
      },
      { timeout: 60_000 },
    );
  }
}
