import { destinationFor } from './provider-product';

describe('destinationFor', () => {
  const regions = new Intl.DisplayNames(['en'], { type: 'region' });

  it('names a country with Intl.DisplayNames', () => {
    expect(destinationFor(['SG']).name).toBe(regions.of('SG'));
    expect(destinationFor(['VN']).code).toBe('VN');
  });

  it('joins regions in code order', () => {
    const hk = regions.of('HK') ?? 'HK';
    const mo = regions.of('MO') ?? 'MO';
    expect(destinationFor(['MO', 'HK'])).toMatchObject({ code: 'HK-MO', name: `${hk} & ${mo}` });
  });
});
