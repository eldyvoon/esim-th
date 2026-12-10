import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from '../generated/prisma/client';
import { AppConfig } from '../config/app-config';

export type Tx = Prisma.TransactionClient;

/**
 * Prisma's pg adapter formats DateTime as a UTC wall-clock string without an offset. Postgres then
 * reads that string in the session TimeZone. A non-UTC session (e.g. Asia/Kuching) stores every
 * instant 8 hours early, so Job.runAt of "now + 15m" is already due and reconcile jobs burn out
 * before the webhook arrives. Pin UTC on the connection string so it applies before any query.
 */
export function withUtcSession(connectionString: string): string {
  const url = new URL(connectionString);
  const options = url.searchParams.get('options');
  const tz = '-c TimeZone=UTC';
  url.searchParams.set('options', options ? `${options} ${tz}` : tz);
  return url.toString();
}

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  constructor(config: AppConfig) {
    super({ adapter: new PrismaPg({ connectionString: withUtcSession(config.env.DATABASE_URL) }) });
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
