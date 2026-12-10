import { Logger } from '@nestjs/common';
import { z } from 'zod';
import { errorMessage } from '../common/assert';
import {
  CreateOrderRequest,
  ProviderApi,
  ProviderBusinessError,
  ProviderOrderInfo,
  ProviderOrderInfoSchema,
  ProviderTransientError,
} from './provider-api';

const Envelope = z.object({
  code: z.string(),
  msg: z.string().optional().default(''),
  subCode: z.string().optional().default(''),
  subMsg: z.string().optional().default(''),
  data: z.unknown(),
});

const TRANSIENT_CODES = new Set(['2000', '0429']);
const TOKEN_CODES = new Set(['2003', '2004']);
const TIMEOUT_MS = 10_000;

class TokenRejectedError extends ProviderTransientError {}

const OrderList = z.object({ list: z.array(ProviderOrderInfoSchema) });

export interface HttpProviderConfig {
  baseUrl: string;
  accountId: string;
  secret: string;
}

async function readJsonBody(response: Response, path: string): Promise<unknown> {
  const type = response.headers.get('content-type') ?? '';
  if (!type.includes('json')) {
    const snippet = (await response.text()).slice(0, 120);
    throw new ProviderTransientError(`http ${response.status} non-json from ${path}: ${snippet}`);
  }
  try {
    return await response.json();
  } catch (error) {
    throw new ProviderTransientError(`http ${response.status} bad json from ${path}: ${errorMessage(error)}`);
  }
}

/** Real HTTP client for the provider API: bearer token cached for its lifetime, envelope unwrapped. */
export class HttpProviderClient implements ProviderApi {
  private readonly logger = new Logger(HttpProviderClient.name);
  private token?: { value: string; expiresAt: number };
  private tokenInFlight?: Promise<string>;

  constructor(private readonly config: HttpProviderConfig) {}

  async createOrder(req: CreateOrderRequest): Promise<{ orderNo: string | null }> {
    const data = z.object({ orderNo: z.string() }).parse(await this.call('/eSIMApi/v2/order/create', req));
    return { orderNo: data.orderNo };
  }

  async findOrders(query: { orderNo?: string; channelOrderNo?: string; iccid?: string }): Promise<ProviderOrderInfo[]> {
    return OrderList.parse(await this.call('/eSIMApi/v2/order/orders', query)).list;
  }

  private async getToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    this.tokenInFlight ??= this.fetchToken().finally(() => {
      this.tokenInFlight = undefined;
    });
    return this.tokenInFlight;
  }

  private async fetchToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    const data = z
      .object({ accessToken: z.string(), expires: z.number() })
      .parse(await this.post('/oauth/token', { accountId: this.config.accountId, secret: this.config.secret }));
    this.token = { value: data.accessToken, expiresAt: Date.now() + data.expires * 1000 };
    return this.token.value;
  }

  private async call(path: string, body: unknown, retriedToken = false): Promise<unknown> {
    try {
      return await this.post(path, body, await this.getToken());
    } catch (error) {
      if (error instanceof TokenRejectedError && !retriedToken) {
        this.token = undefined;
        return this.call(path, body, true);
      }
      throw error;
    }
  }

  private async post(path: string, body: unknown, token?: string): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(this.config.baseUrl + path, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json;charset=UTF-8',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      throw new ProviderTransientError(`network: ${errorMessage(error)}`);
    }
    if (response.status >= 500) throw new ProviderTransientError(`http ${response.status}`);
    const envelope = Envelope.parse(await readJsonBody(response, path));
    if (envelope.code === '0000') return envelope.data;
    if (TOKEN_CODES.has(envelope.code)) throw new TokenRejectedError(`token rejected (${envelope.code})`);
    if (TRANSIENT_CODES.has(envelope.code)) throw new ProviderTransientError(`${envelope.code} ${envelope.msg}`);
    this.logger.warn(`${path} → ${envelope.code}/${envelope.subCode} ${envelope.subMsg || envelope.msg}`);
    throw new ProviderBusinessError(envelope.code, envelope.subCode, envelope.subMsg || envelope.msg);
  }
}
