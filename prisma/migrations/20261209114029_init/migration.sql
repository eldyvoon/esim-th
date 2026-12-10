-- CreateEnum
CREATE TYPE "Channel" AS ENUM ('WEBSITE', 'SHOPEE', 'LAZADA');

-- CreateEnum
CREATE TYPE "ProductType" AS ENUM ('DAILY_PACK', 'DATA_PACK');

-- CreateEnum
CREATE TYPE "ListingStatus" AS ENUM ('DRAFT', 'ACTIVE', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "EsimStatus" AS ENUM ('PENDING', 'PURCHASING', 'ISSUED', 'DELIVERED', 'FAILED', 'REFUNDED');

-- CreateEnum
CREATE TYPE "PurchaseStatus" AS ENUM ('CREATED', 'SUBMITTED', 'ISSUED', 'FAILED');

-- CreateEnum
CREATE TYPE "RefundSource" AS ENUM ('CHANNEL', 'BUYER');

-- CreateEnum
CREATE TYPE "RefundStatus" AS ENUM ('REQUESTED', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "UsageAtRefund" AS ENUM ('NOT_ISSUED', 'UNUSED', 'USED');

-- CreateEnum
CREATE TYPE "ProviderCreditStatus" AS ENUM ('NOT_APPLICABLE', 'PENDING', 'RECORDED');

-- CreateEnum
CREATE TYPE "TransactionSource" AS ENUM ('WEBSITE_PAYMENT', 'SHOPEE_ESCROW', 'LAZADA_FINANCE');

-- CreateEnum
CREATE TYPE "JobStatus" AS ENUM ('PENDING', 'RUNNING', 'DONE', 'FAILED');

-- CreateTable
CREATE TABLE "Destination" (
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "countryCodes" TEXT[],

    CONSTRAINT "Destination_pkey" PRIMARY KEY ("code")
);

-- CreateTable
CREATE TABLE "ProviderProduct" (
    "productCode" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" "ProductType" NOT NULL,
    "destinationCode" TEXT NOT NULL,
    "netPriceUsd" DECIMAL(28,2) NOT NULL,
    "usageDays" INTEGER NOT NULL,
    "validityDays" INTEGER NOT NULL,
    "dataMb" INTEGER,
    "dataLabel" TEXT NOT NULL,
    "activeType" TEXT NOT NULL,
    "ruleDesc" TEXT NOT NULL,
    "onSale" BOOLEAN NOT NULL DEFAULT true,
    "providerModifiedAt" TIMESTAMP(3),
    "raw" JSONB NOT NULL,
    "syncedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProviderProduct_pkey" PRIMARY KEY ("productCode")
);

-- CreateTable
CREATE TABLE "PricingConfig" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "markup" DECIMAL(8,4) NOT NULL,
    "usdToMyr" DECIMAL(12,6) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PricingConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Listing" (
    "id" TEXT NOT NULL,
    "channel" "Channel" NOT NULL,
    "groupKey" TEXT NOT NULL,
    "destinationCode" TEXT NOT NULL,
    "productType" "ProductType" NOT NULL,
    "title" TEXT NOT NULL,
    "tier1Name" TEXT NOT NULL,
    "tier1Options" TEXT[],
    "tier2Name" TEXT NOT NULL,
    "tier2Options" TEXT[],
    "status" "ListingStatus" NOT NULL DEFAULT 'DRAFT',
    "externalItemId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Listing_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ListingVariation" (
    "id" TEXT NOT NULL,
    "listingId" TEXT NOT NULL,
    "channel" "Channel" NOT NULL,
    "productCode" TEXT NOT NULL,
    "sellerSku" TEXT NOT NULL,
    "tier1Index" INTEGER NOT NULL,
    "tier2Index" INTEGER NOT NULL,
    "priceOverrideMyr" DECIMAL(12,2),
    "externalSkuId" TEXT,
    "lastPushedPriceMyr" DECIMAL(12,2),
    "lastPushedAt" TIMESTAMP(3),

    CONSTRAINT "ListingVariation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Order" (
    "id" TEXT NOT NULL,
    "channel" "Channel" NOT NULL,
    "externalOrderId" TEXT NOT NULL,
    "channelStatus" TEXT NOT NULL,
    "buyerName" TEXT,
    "buyerEmail" TEXT,
    "grossAmountMyr" DECIMAL(12,2) NOT NULL,
    "placedAt" TIMESTAMP(3) NOT NULL,
    "raw" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Order_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrderItem" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "externalLineId" TEXT NOT NULL,
    "variationId" TEXT NOT NULL,
    "productCode" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unitPriceMyr" DECIMAL(12,2) NOT NULL,

    CONSTRAINT "OrderItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EsimUnit" (
    "id" TEXT NOT NULL,
    "orderItemId" TEXT NOT NULL,
    "unitIndex" INTEGER NOT NULL,
    "status" "EsimStatus" NOT NULL DEFAULT 'PENDING',
    "iccid" TEXT,
    "qrCode" TEXT,
    "providerOrderNo" TEXT,
    "providerOrderStatus" TEXT,
    "providerStatusAt" TIMESTAMP(3),
    "profileState" TEXT,
    "profileStateAt" TIMESTAMP(3),
    "issuedAt" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),
    "failureReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EsimUnit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProviderPurchase" (
    "id" TEXT NOT NULL,
    "unitId" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL,
    "idempotencyKey" UUID NOT NULL,
    "channelOrderNo" TEXT NOT NULL,
    "productCode" TEXT NOT NULL,
    "costUsd" DECIMAL(28,2) NOT NULL,
    "usdToMyr" DECIMAL(12,6) NOT NULL,
    "status" "PurchaseStatus" NOT NULL DEFAULT 'CREATED',
    "providerOrderNo" TEXT,
    "iccid" TEXT,
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "submittedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProviderPurchase_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProviderWebhookEvent" (
    "id" TEXT NOT NULL,
    "eventType" INTEGER,
    "signatureValid" BOOLEAN NOT NULL,
    "payload" JSONB NOT NULL,
    "error" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),

    CONSTRAINT "ProviderWebhookEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Refund" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "source" "RefundSource" NOT NULL,
    "externalRefundId" TEXT NOT NULL,
    "status" "RefundStatus" NOT NULL DEFAULT 'REQUESTED',
    "reason" TEXT,
    "buyerRefundMyr" DECIMAL(12,2) NOT NULL,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" TIMESTAMP(3),

    CONSTRAINT "Refund_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RefundLine" (
    "id" TEXT NOT NULL,
    "refundId" TEXT NOT NULL,
    "unitId" TEXT NOT NULL,
    "buyerRefundMyr" DECIMAL(12,2) NOT NULL,
    "usageAtRefund" "UsageAtRefund" NOT NULL,
    "providerCreditStatus" "ProviderCreditStatus" NOT NULL,
    "providerCreditUsd" DECIMAL(28,2),
    "providerCreditUsdToMyr" DECIMAL(12,6),
    "providerCreditNote" TEXT,
    "providerCreditRecordedAt" TIMESTAMP(3),

    CONSTRAINT "RefundLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ChannelTransaction" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "source" "TransactionSource" NOT NULL,
    "externalId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "amountMyr" DECIMAL(12,2) NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "raw" JSONB,

    CONSTRAINT "ChannelTransaction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Job" (
    "id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "dedupeKey" TEXT,
    "status" "JobStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "runAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Job_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ProviderProduct_destinationCode_type_idx" ON "ProviderProduct"("destinationCode", "type");

-- CreateIndex
CREATE UNIQUE INDEX "Listing_channel_groupKey_key" ON "Listing"("channel", "groupKey");

-- CreateIndex
CREATE UNIQUE INDEX "Listing_channel_externalItemId_key" ON "Listing"("channel", "externalItemId");

-- CreateIndex
CREATE UNIQUE INDEX "Listing_id_channel_key" ON "Listing"("id", "channel");

-- CreateIndex
CREATE UNIQUE INDEX "ListingVariation_channel_productCode_key" ON "ListingVariation"("channel", "productCode");

-- CreateIndex
CREATE UNIQUE INDEX "ListingVariation_channel_sellerSku_key" ON "ListingVariation"("channel", "sellerSku");

-- CreateIndex
CREATE UNIQUE INDEX "ListingVariation_listingId_tier1Index_tier2Index_key" ON "ListingVariation"("listingId", "tier1Index", "tier2Index");

-- CreateIndex
CREATE INDEX "Order_placedAt_idx" ON "Order"("placedAt");

-- CreateIndex
CREATE UNIQUE INDEX "Order_channel_externalOrderId_key" ON "Order"("channel", "externalOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "OrderItem_orderId_externalLineId_key" ON "OrderItem"("orderId", "externalLineId");

-- CreateIndex
CREATE UNIQUE INDEX "EsimUnit_iccid_key" ON "EsimUnit"("iccid");

-- CreateIndex
CREATE UNIQUE INDEX "EsimUnit_providerOrderNo_key" ON "EsimUnit"("providerOrderNo");

-- CreateIndex
CREATE INDEX "EsimUnit_status_idx" ON "EsimUnit"("status");

-- CreateIndex
CREATE UNIQUE INDEX "EsimUnit_orderItemId_unitIndex_key" ON "EsimUnit"("orderItemId", "unitIndex");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderPurchase_idempotencyKey_key" ON "ProviderPurchase"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderPurchase_channelOrderNo_key" ON "ProviderPurchase"("channelOrderNo");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderPurchase_providerOrderNo_key" ON "ProviderPurchase"("providerOrderNo");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderPurchase_unitId_attempt_key" ON "ProviderPurchase"("unitId", "attempt");

-- CreateIndex
CREATE UNIQUE INDEX "Refund_orderId_externalRefundId_key" ON "Refund"("orderId", "externalRefundId");

-- CreateIndex
CREATE INDEX "RefundLine_unitId_idx" ON "RefundLine"("unitId");

-- CreateIndex
CREATE UNIQUE INDEX "RefundLine_refundId_unitId_key" ON "RefundLine"("refundId", "unitId");

-- CreateIndex
CREATE INDEX "ChannelTransaction_orderId_idx" ON "ChannelTransaction"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "ChannelTransaction_source_externalId_key" ON "ChannelTransaction"("source", "externalId");

-- CreateIndex
CREATE UNIQUE INDEX "Job_dedupeKey_key" ON "Job"("dedupeKey");

-- CreateIndex
CREATE INDEX "Job_status_runAt_idx" ON "Job"("status", "runAt");

-- AddForeignKey
ALTER TABLE "ProviderProduct" ADD CONSTRAINT "ProviderProduct_destinationCode_fkey" FOREIGN KEY ("destinationCode") REFERENCES "Destination"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Listing" ADD CONSTRAINT "Listing_destinationCode_fkey" FOREIGN KEY ("destinationCode") REFERENCES "Destination"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ListingVariation" ADD CONSTRAINT "ListingVariation_listingId_channel_fkey" FOREIGN KEY ("listingId", "channel") REFERENCES "Listing"("id", "channel") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ListingVariation" ADD CONSTRAINT "ListingVariation_productCode_fkey" FOREIGN KEY ("productCode") REFERENCES "ProviderProduct"("productCode") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_variationId_fkey" FOREIGN KEY ("variationId") REFERENCES "ListingVariation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EsimUnit" ADD CONSTRAINT "EsimUnit_orderItemId_fkey" FOREIGN KEY ("orderItemId") REFERENCES "OrderItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderPurchase" ADD CONSTRAINT "ProviderPurchase_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "EsimUnit"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RefundLine" ADD CONSTRAINT "RefundLine_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "Refund"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RefundLine" ADD CONSTRAINT "RefundLine_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "EsimUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChannelTransaction" ADD CONSTRAINT "ChannelTransaction_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;
