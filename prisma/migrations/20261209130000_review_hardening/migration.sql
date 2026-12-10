-- Hand-edited after `prisma migrate diff`:
--  * timestamp -> timestamptz conversions read the stored values as UTC (how Prisma wrote them);
--    the default cast would read them in the session time zone and shift them.
--  * CHECK constraints (Prisma does not model them, and leaves them in place).

-- DropIndex
DROP INDEX "Job_status_runAt_idx";

-- DropIndex
DROP INDEX "ListingVariation_channel_sellerSku_key";

-- AlterTable
ALTER TABLE "ChannelTransaction" ALTER COLUMN "occurredAt" SET DATA TYPE TIMESTAMPTZ(3) USING "occurredAt" AT TIME ZONE 'UTC';

-- AlterTable
ALTER TABLE "EsimUnit" ALTER COLUMN "providerStatusAt" SET DATA TYPE TIMESTAMPTZ(3) USING "providerStatusAt" AT TIME ZONE 'UTC',
ALTER COLUMN "profileStateAt" SET DATA TYPE TIMESTAMPTZ(3) USING "profileStateAt" AT TIME ZONE 'UTC',
ALTER COLUMN "issuedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "issuedAt" AT TIME ZONE 'UTC',
ALTER COLUMN "deliveredAt" SET DATA TYPE TIMESTAMPTZ(3) USING "deliveredAt" AT TIME ZONE 'UTC',
ALTER COLUMN "createdAt" SET DATA TYPE TIMESTAMPTZ(3) USING "createdAt" AT TIME ZONE 'UTC',
ALTER COLUMN "updatedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "updatedAt" AT TIME ZONE 'UTC';

-- AlterTable
ALTER TABLE "Job" ALTER COLUMN "runAt" SET DATA TYPE TIMESTAMPTZ(3) USING "runAt" AT TIME ZONE 'UTC',
ALTER COLUMN "lockedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "lockedAt" AT TIME ZONE 'UTC',
ALTER COLUMN "createdAt" SET DATA TYPE TIMESTAMPTZ(3) USING "createdAt" AT TIME ZONE 'UTC',
ALTER COLUMN "updatedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "updatedAt" AT TIME ZONE 'UTC';

-- AlterTable
ALTER TABLE "Listing" ALTER COLUMN "createdAt" SET DATA TYPE TIMESTAMPTZ(3) USING "createdAt" AT TIME ZONE 'UTC',
ALTER COLUMN "updatedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "updatedAt" AT TIME ZONE 'UTC';

-- AlterTable
ALTER TABLE "ListingVariation" ALTER COLUMN "tier1Index" DROP NOT NULL,
ALTER COLUMN "tier2Index" DROP NOT NULL,
ALTER COLUMN "lastPushedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "lastPushedAt" AT TIME ZONE 'UTC';

-- AlterTable
ALTER TABLE "Order" ALTER COLUMN "placedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "placedAt" AT TIME ZONE 'UTC',
ALTER COLUMN "createdAt" SET DATA TYPE TIMESTAMPTZ(3) USING "createdAt" AT TIME ZONE 'UTC',
ALTER COLUMN "updatedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "updatedAt" AT TIME ZONE 'UTC';

-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN     "cancelledAt" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "PricingConfig" ALTER COLUMN "updatedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "updatedAt" AT TIME ZONE 'UTC';

-- AlterTable
ALTER TABLE "ProviderProduct" ALTER COLUMN "providerModifiedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "providerModifiedAt" AT TIME ZONE 'UTC',
ALTER COLUMN "syncedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "syncedAt" AT TIME ZONE 'UTC';

-- AlterTable
ALTER TABLE "ProviderPurchase" ADD COLUMN     "surplus" BOOLEAN NOT NULL DEFAULT false,
ALTER COLUMN "submittedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "submittedAt" AT TIME ZONE 'UTC',
ALTER COLUMN "completedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "completedAt" AT TIME ZONE 'UTC',
ALTER COLUMN "createdAt" SET DATA TYPE TIMESTAMPTZ(3) USING "createdAt" AT TIME ZONE 'UTC';

-- AlterTable
ALTER TABLE "ProviderWebhookEvent" ALTER COLUMN "receivedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "receivedAt" AT TIME ZONE 'UTC',
ALTER COLUMN "processedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "processedAt" AT TIME ZONE 'UTC';

-- AlterTable
ALTER TABLE "Refund" ALTER COLUMN "requestedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "requestedAt" AT TIME ZONE 'UTC',
ALTER COLUMN "decidedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "decidedAt" AT TIME ZONE 'UTC';

-- AlterTable
ALTER TABLE "RefundLine" ALTER COLUMN "providerCreditRecordedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "providerCreditRecordedAt" AT TIME ZONE 'UTC';

-- CreateIndex
CREATE INDEX "Job_runAt_idx" ON "Job"("runAt") WHERE (status = ANY (ARRAY['PENDING'::"JobStatus", 'RUNNING'::"JobStatus"]));

-- CreateIndex
CREATE INDEX "Job_status_updatedAt_idx" ON "Job"("status", "updatedAt");

-- CreateIndex
CREATE INDEX "ListingVariation_productCode_idx" ON "ListingVariation"("productCode");

-- CreateIndex
CREATE UNIQUE INDEX "ListingVariation_channel_sellerSku_key" ON "ListingVariation"("channel", "sellerSku") WHERE ("listingId" IS NOT NULL);

-- CreateIndex
CREATE INDEX "OrderItem_variationId_idx" ON "OrderItem"("variationId");

-- CreateIndex
CREATE INDEX "ProviderWebhookEvent_receivedAt_idx" ON "ProviderWebhookEvent"("receivedAt");

-- CreateIndex
CREATE INDEX "RefundLine_providerCreditStatus_idx" ON "RefundLine"("providerCreditStatus");

-- Detached SKUs have no grid position.
UPDATE "ListingVariation" SET "tier1Index" = NULL, "tier2Index" = NULL WHERE "listingId" IS NULL;

ALTER TABLE "ListingVariation"
  ADD CONSTRAINT "ListingVariation_placement_check"
    CHECK ((("listingId" IS NULL) = ("tier1Index" IS NULL)) AND (("listingId" IS NULL) = ("tier2Index" IS NULL))),
  ADD CONSTRAINT "ListingVariation_tier_index_check" CHECK ("tier1Index" >= 0 AND "tier2Index" >= 0),
  ADD CONSTRAINT "ListingVariation_price_override_check" CHECK ("priceOverrideMyr" > 0);

ALTER TABLE "PricingConfig"
  ADD CONSTRAINT "PricingConfig_positive_check" CHECK ("markup" > 0 AND "usdToMyr" > 0);

ALTER TABLE "ProviderProduct" ADD CONSTRAINT "ProviderProduct_net_price_check" CHECK ("netPriceUsd" >= 0);

ALTER TABLE "Order" ADD CONSTRAINT "Order_gross_check" CHECK ("grossAmountMyr" >= 0);

ALTER TABLE "OrderItem"
  ADD CONSTRAINT "OrderItem_quantity_check" CHECK ("quantity" > 0),
  ADD CONSTRAINT "OrderItem_unit_price_check" CHECK ("unitPriceMyr" >= 0);

ALTER TABLE "EsimUnit" ADD CONSTRAINT "EsimUnit_unit_index_check" CHECK ("unitIndex" >= 0);

ALTER TABLE "ProviderPurchase"
  ADD CONSTRAINT "ProviderPurchase_attempt_check" CHECK ("attempt" > 0),
  ADD CONSTRAINT "ProviderPurchase_cost_check" CHECK ("costUsd" >= 0 AND "usdToMyr" > 0);

ALTER TABLE "Refund" ADD CONSTRAINT "Refund_buyer_refund_check" CHECK ("buyerRefundMyr" >= 0);

ALTER TABLE "RefundLine"
  ADD CONSTRAINT "RefundLine_buyer_refund_check" CHECK ("buyerRefundMyr" >= 0),
  ADD CONSTRAINT "RefundLine_provider_credit_check" CHECK ("providerCreditUsd" >= 0 AND "providerCreditUsdToMyr" > 0),
  ADD CONSTRAINT "RefundLine_recorded_credit_check"
    CHECK (("providerCreditStatus" = 'RECORDED') = ("providerCreditUsd" IS NOT NULL AND "providerCreditUsdToMyr" IS NOT NULL));
