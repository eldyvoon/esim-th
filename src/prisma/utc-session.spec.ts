import { withUtcSession } from './prisma.service';

describe('withUtcSession', () => {
  it('pins TimeZone=UTC on a bare connection string', () => {
    expect(withUtcSession('postgresql://esim:esim@localhost:5432/esim_test')).toContain(
      'options=-c+TimeZone%3DUTC',
    );
  });

  it('appends to an existing options query param', () => {
    const url = withUtcSession('postgresql://esim:esim@localhost:5432/esim_test?options=-c%20search_path%3Dpublic');
    expect(decodeURIComponent(new URL(url).searchParams.get('options') ?? '')).toBe(
      '-c search_path=public -c TimeZone=UTC',
    );
  });
});
