import { z } from 'zod';

const EnvSchema = z.object({
  DATABASE_URL: z.string().min(1),
  PORT: z.coerce.number().int().default(3000),
  DEFAULT_MARKUP: z.string().default('1.5'),
  DEFAULT_USD_TO_MYR: z.string().default('4.00'),
  PROVIDER_MODE: z.enum(['fake', 'http']).default('fake'),
  PROVIDER_BASE_URL: z.string().default('https://provider.example.com/openapi'),
  PROVIDER_ACCOUNT_ID: z.string().default(''),
  PROVIDER_SECRET: z.string().default(''),
  PROVIDER_WEBHOOK_SECRET: z.string().min(1),
  CHANNEL_MODE: z.enum(['fake', 'http']).default('fake'),
  SHOPEE_BASE_URL: z.string().default('https://partner.shopeemobile.com'),
  SHOPEE_PARTNER_ID: z.coerce.number().int().default(0),
  SHOPEE_PARTNER_KEY: z.string().min(1),
  SHOPEE_SHOP_ID: z.coerce.number().int().default(0),
  SHOPEE_ACCESS_TOKEN: z.string().default(''),
  SHOPEE_PUSH_URL: z.string().min(1),
  LAZADA_BASE_URL: z.string().default('https://api.lazada.com.my/rest'),
  LAZADA_APP_KEY: z.string().min(1),
  LAZADA_APP_SECRET: z.string().min(1),
  LAZADA_ACCESS_TOKEN: z.string().default(''),
  SHOPEE_ESTIMATED_FEE_RATE: z.string().default('0.15'),
  LAZADA_ESTIMATED_FEE_RATE: z.string().default('0.12'),
  JOBS_WORKER: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  /** Opt-in only: fake-provider admin helpers. Default off so a mis-set PROVIDER_MODE cannot expose them. */
  ENABLE_DEV_ENDPOINTS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});

/** Parsed environment. Injected everywhere instead of reading process.env directly. */
export class AppConfig {
  constructor(readonly env: z.infer<typeof EnvSchema>) {}

  static fromEnv(source: NodeJS.ProcessEnv = process.env): AppConfig {
    return new AppConfig(EnvSchema.parse(source));
  }
}
