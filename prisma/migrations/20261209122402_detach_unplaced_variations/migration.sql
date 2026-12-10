-- DropForeignKey
ALTER TABLE "ListingVariation" DROP CONSTRAINT "ListingVariation_listingId_channel_fkey";

-- AlterTable
ALTER TABLE "ListingVariation" ALTER COLUMN "listingId" DROP NOT NULL;

-- AddForeignKey
ALTER TABLE "ListingVariation" ADD CONSTRAINT "ListingVariation_listingId_channel_fkey" FOREIGN KEY ("listingId", "channel") REFERENCES "Listing"("id", "channel") ON DELETE RESTRICT ON UPDATE CASCADE;
