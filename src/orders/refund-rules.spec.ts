import { Decimal } from '../common/money';
import { allocate, usageOf } from './refund.service';

describe('usageOf', () => {
  const unit = (iccid: string | null, providerOrderStatus: string | null, profileState: string | null) => ({ iccid, providerOrderStatus, profileState });

  it('classifies the three refund cases', () => {
    expect(usageOf(unit(null, null, null))).toBe('NOT_ISSUED');
    expect(usageOf(unit('8985', null, null))).toBe('UNUSED');
    expect(usageOf(unit('8985', 'NOTACTIVE', 'Released'))).toBe('UNUSED');
    expect(usageOf(unit('8985', 'NOTACTIVE', 'Installed'))).toBe('USED');
    expect(usageOf(unit('8985', 'INUSE', null))).toBe('USED');
    expect(usageOf(unit('8985', 'ABANDON', null))).toBe('UNUSED');
    expect(usageOf(unit('8985', 'NOTACTIVE', 'failed'))).toBe('UNUSED');
    expect(usageOf(unit('8985', 'NOTACTIVE', 'downloadfail'))).toBe('UNUSED');
    expect(usageOf(unit('8985', 'NOTACTIVE', 'Error'))).toBe('UNUSED');
    expect(usageOf(unit('8985', 'NOTACTIVE', 'unavailable'))).toBe('UNUSED');
    expect(usageOf(unit('8985', 'NOTACTIVE', 'Unavailable'))).toBe('UNUSED');
    expect(usageOf(unit('8985', 'ABANDON', 'Installed'))).toBe('USED');
    expect(usageOf(unit('8985', 'INUSE', 'Error'))).toBe('USED');
    expect(usageOf(unit('8985', 'NOTACTIVE', 'downloaded'))).toBe('USED');
  });
});

describe('allocate', () => {
  it('splits a platform refund across units by price, rounding into the last unit', () => {
    const shares = allocate('10.00', [new Decimal('20'), new Decimal('20'), new Decimal('20')]);
    expect(shares.map((s) => s.toFixed(2))).toEqual(['3.33', '3.33', '3.34']);
  });
});
