import { JOBS, type JobsService } from '../jobs/jobs.service';
import type { Tx } from '../prisma/prisma.service';

/**
 * Once every eSIM of a marketplace order is delivered or refunded (and at least one was
 * delivered), queue the "mark shipped" call. A FAILED unit holds it back until it is refunded.
 */
export async function enqueueFulfilmentIfDone(tx: Tx, jobs: JobsService, orderId: string): Promise<void> {
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { channel: true } });
  if (order.channel === 'WEBSITE') return;
  const units = await tx.esimUnit.findMany({ where: { orderItem: { orderId } }, select: { status: true } });
  const done = units.every((u) => u.status === 'DELIVERED' || u.status === 'REFUNDED');
  if (done && units.some((u) => u.status === 'DELIVERED')) {
    await jobs.enqueue(tx, JOBS.channelFulfil, { orderId }, { dedupeKey: `fulfil:${orderId}` });
  }
}
