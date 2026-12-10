import { Logger } from '@nestjs/common';
import type { Channel } from '../generated/prisma/enums';

export interface EsimDeliveryMessage {
  channel: Channel;
  externalOrderId: string;
  buyerEmail: string | null;
  unitId: string;
  productName: string;
  iccid: string;
  qrCode: string;
}

/**
 * Sends an eSIM to the buyer: website → email with the QR code; Shopee → seller chat message;
 * Lazada → IM message (marketplace buyer emails are masked, so the platform channel is the only one).
 */
export interface EsimDelivery {
  deliver(message: EsimDeliveryMessage): Promise<void>;
}

export const ESIM_DELIVERY = Symbol('ESIM_DELIVERY');

/** Stub: logs and keeps the messages so tests and the demo can inspect them. */
export class RecordingEsimDelivery implements EsimDelivery {
  private readonly logger = new Logger('EsimDelivery');
  readonly sent: EsimDeliveryMessage[] = [];

  deliver(message: EsimDeliveryMessage): Promise<void> {
    this.sent.push(message);
    this.logger.log(`[${message.channel}] ${message.externalOrderId}: ${message.productName} → ${message.qrCode}`);
    return Promise.resolve();
  }
}
