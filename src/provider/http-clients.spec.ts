import { LazadaHttpGateway } from '../channels/lazada/lazada.gateway';
import { ShopeeHttpGateway } from '../channels/shopee/shopee.gateway';
import { AppConfig } from '../config/app-config';
import { HttpProviderClient } from './http-provider.client';
import { ProviderTransientError } from './provider-api';

const originalFetch = global.fetch;

afterEach(() => {
  global.fetch = originalFetch;
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function htmlResponse(html: string, status: number): Response {
  return new Response(html, {
    status,
    headers: { 'content-type': 'text/html' },
  });
}

describe('HttpProviderClient', () => {
  it('deduplicates concurrent /oauth/token requests via single-flight', async () => {
    let tokenCalls = 0;
    let releaseToken: (() => void) | undefined;
    const tokenGate = new Promise<void>((resolve) => {
      releaseToken = resolve;
    });

    global.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/oauth/token')) {
        tokenCalls += 1;
        await tokenGate;
        return jsonResponse({ code: '0000', data: { accessToken: 'tok-1', expires: 3600 } });
      }
      return jsonResponse({ code: '0000', data: { list: [] } });
    };

    const client = new HttpProviderClient({ baseUrl: 'https://provider.test', accountId: 'acc', secret: 'sec' });
    const p1 = client.findOrders({ orderNo: 'A' });
    const p2 = client.findOrders({ orderNo: 'B' });
    releaseToken?.();
    await Promise.all([p1, p2]);

    expect(tokenCalls).toBe(1);
  });

  it('throws ProviderTransientError on a non-JSON HTML error page instead of SyntaxError', async () => {
    global.fetch = () => Promise.resolve(htmlResponse('<html>502 Bad Gateway</html>', 403));

    const client = new HttpProviderClient({ baseUrl: 'https://provider.test', accountId: 'acc', secret: 'sec' });
    await expect(client.findOrders({ orderNo: 'A' })).rejects.toThrow(ProviderTransientError);
  });
});

describe('marketplace HTTP gateways non-JSON guards', () => {
  it('ShopeeHttpGateway rejects HTML gateway errors with a clear message', async () => {
    global.fetch = () => Promise.resolve(htmlResponse('<html>502 Bad Gateway</html>', 502));
    const gw = new ShopeeHttpGateway({
      baseUrl: 'https://shopee.test',
      partnerId: 1,
      partnerKey: 'k',
      shopId: 2,
      accessToken: 'tok',
      pushUrl: 'https://our.test/webhooks/shopee',
    });
    await expect(gw.fetchOrder('SN1')).rejects.toThrow(/non-json/i);
  });

  it('LazadaHttpGateway rejects non-2xx HTML errors with a clear message', async () => {
    global.fetch = () => Promise.resolve(htmlResponse('<html>502 Bad Gateway</html>', 502));
    const gw = new LazadaHttpGateway({
      baseUrl: 'https://lazada.test',
      appKey: 'k',
      appSecret: 's',
      accessToken: 'tok',
    });
    await expect(gw.fetchOrder('LZ1')).rejects.toThrow(/http 502/i);
  });
});

describe('AppConfig dev endpoints gate', () => {
  it('defaults ENABLE_DEV_ENDPOINTS to false and only enables it when explicitly true', () => {
    const base = {
      DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
      PROVIDER_WEBHOOK_SECRET: 's',
      SHOPEE_PARTNER_KEY: 's',
      SHOPEE_PUSH_URL: 'https://example.com',
      LAZADA_APP_KEY: 'k',
      LAZADA_APP_SECRET: 's',
    };
    expect(AppConfig.fromEnv(base).env.ENABLE_DEV_ENDPOINTS).toBe(false);
    expect(AppConfig.fromEnv({ ...base, ENABLE_DEV_ENDPOINTS: 'true' }).env.ENABLE_DEV_ENDPOINTS).toBe(true);
  });
});
