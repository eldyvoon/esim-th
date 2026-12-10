import { defaultPriceMyr, effectivePriceMyr } from './pricing-rule';

describe('pricing rule', () => {
  const rule = { markup: '1.5', usdToMyr: '4.00' };

  it('is cost × 1.5 × 4.00, rounded to sen (brief: China Daily 1GB 4 days = 17.28)', () => {
    expect(defaultPriceMyr('2.88', rule).toFixed(2)).toBe('17.28');
    expect(defaultPriceMyr('0.86', rule).toFixed(2)).toBe('5.16');
  });

  it('rounds half up', () => {
    expect(defaultPriceMyr('1.00', { markup: '1.333', usdToMyr: '1' }).toFixed(2)).toBe('1.33');
    expect(defaultPriceMyr('1.00', { markup: '1.335', usdToMyr: '1' }).toFixed(2)).toBe('1.34');
  });

  it('uses the admin override when there is one', () => {
    expect(effectivePriceMyr('2.88', '19.90', rule).toFixed(2)).toBe('19.90');
    expect(effectivePriceMyr('2.88', null, rule).toFixed(2)).toBe('17.28');
  });
});
