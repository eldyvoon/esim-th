import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Flattens a webhook body into `path → value` pairs (provider-api.md §7.5).
 *
 * The provider does not specify arrays. We flatten them with the element index as a path segment
 * (`data.data.0.iccid`, `data.data.0.iccidOrderList.0`), exactly like object keys: it keeps the
 * one-rule-for-everything shape of the spec, signs every leaf individually (so no value can be
 * swapped between elements), and is order-sensitive, which matches arrays being ordered.
 * Null, undefined and empty-string values are skipped; empty arrays/objects contribute nothing.
 */
export function flattenForSignature(value: unknown, prefix = ''): [string, string][] {
  if (value === null || value === undefined || value === '') return [];
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return [[prefix, String(value)]];
  if (typeof value !== 'object') throw new Error(`Cannot sign a ${typeof value} at "${prefix}"`);
  const entries: [string, unknown][] = Array.isArray(value)
    ? value.map((v: unknown, i): [string, unknown] => [String(i), v])
    : Object.entries(value);
  return entries.flatMap(([k, v]) => flattenForSignature(v, prefix ? `${prefix}.${k}` : k));
}

export function signProviderPayload(body: Record<string, unknown>, secret: string): string {
  const { sign: _sign, ...rest } = body;
  const joined = flattenForSignature(rest)
    .map(([k, v]) => k + v)
    .sort()
    .join('');
  return createHash('md5').update(secret + joined + secret, 'utf8').digest('hex');
}

export function verifyProviderSignature(body: Record<string, unknown>, secret: string): boolean {
  if (typeof body.sign !== 'string' || !/^[0-9a-f]{32}$/i.test(body.sign)) return false;
  const expected = Buffer.from(signProviderPayload(body, secret), 'hex');
  return timingSafeEqual(expected, Buffer.from(body.sign.toLowerCase(), 'hex'));
}
