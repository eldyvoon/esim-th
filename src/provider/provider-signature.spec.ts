import { createHash } from 'node:crypto';
import { flattenForSignature, signProviderPayload, verifyProviderSignature } from './provider-signature';

const md5 = (s: string) => createHash('md5').update(s).digest('hex');

describe('provider webhook signature (§7.5)', () => {
  it('matches the example in the provider docs', () => {
    expect(signProviderPayload({ foo: 1, bar: 2, foo_bar: 3, foobar: 4, sign: 'x' }, 'S')).toBe(
      md5('S' + 'bar2foo1foo_bar3foobar4' + 'S'),
    );
  });

  it('flattens nested objects with dot paths, arrays by index, and skips null/empty values', () => {
    expect(
      flattenForSignature({ a: { b: 'x', c: null, d: '' }, list: [{ iccid: '1' }, { iccid: '2', ids: ['p', 'q'] }] }),
    ).toEqual([
      ['a.b', 'x'],
      ['list.0.iccid', '1'],
      ['list.1.iccid', '2'],
      ['list.1.ids.0', 'p'],
      ['list.1.ids.1', 'q'],
    ]);
  });

  it('accepts a correctly signed event and rejects a tampered one', () => {
    const body = { code: '0000', data: { eventType: 1, orderInfo: { iccid: '8985', qrCode: 'LPA:1$a$b' } } };
    const signed = { ...body, sign: signProviderPayload(body, 'secret') };
    expect(verifyProviderSignature(signed, 'secret')).toBe(true);
    expect(verifyProviderSignature({ ...signed, data: { ...body.data, orderInfo: { iccid: '9999', qrCode: 'LPA:1$a$b' } } }, 'secret')).toBe(false);
    expect(verifyProviderSignature(signed, 'other-secret')).toBe(false);
    expect(verifyProviderSignature({ ...body, sign: 'not-hex' }, 'secret')).toBe(false);
  });
});
