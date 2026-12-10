/*
  Warnings:

  - You are about to drop the column `signatureValid` on the `ProviderWebhookEvent` table. All the data in the column will be lost.

*/
-- AlterTable
ALTER TABLE "ProviderWebhookEvent" DROP COLUMN "signatureValid";
