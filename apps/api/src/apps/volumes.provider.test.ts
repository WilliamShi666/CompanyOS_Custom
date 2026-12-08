import { describe, expect, test } from 'bun:test';
import { chooseReleaseProvider } from './volumes';

const base = { platinumEnabled: true, platformDefault: 'platinum' };
const cnDefault = { platinumEnabled: true, platformDefault: 'cn-e2b' };

// `previous: 'daytona'` models a stored release row from a removed provider
// (Daytona, since removed): a runtime refresh still passes that stored value.
describe('chooseReleaseProvider', () => {
  test('a release with mounts and no named provider takes platinum when enabled', () => {
    expect(chooseReleaseProvider({ ...base, hasMounts: true })).toEqual({ ok: true, provider: 'platinum' });
    expect(chooseReleaseProvider({ ...cnDefault, hasMounts: true })).toEqual({ ok: true, provider: 'platinum' });
  });

  test('a release with mounts keeps platinum over a stored daytona or cn-e2b previous release', () => {
    expect(chooseReleaseProvider({ ...base, hasMounts: true, previous: 'daytona' })).toEqual({ ok: true, provider: 'platinum' });
    expect(chooseReleaseProvider({ ...cnDefault, hasMounts: true, previous: 'cn-e2b' })).toEqual({ ok: true, provider: 'platinum' });
  });

  test('a named provider wins; mounts on a non-volume provider fail closed', () => {
    expect(chooseReleaseProvider({ ...base, hasMounts: false, requested: 'platinum' })).toEqual({ ok: true, provider: 'platinum' });
    expect(chooseReleaseProvider({ ...base, hasMounts: true, requested: 'platinum' })).toEqual({ ok: true, provider: 'platinum' });
    expect(chooseReleaseProvider({ ...cnDefault, hasMounts: false, requested: 'cn-e2b' })).toEqual({ ok: true, provider: 'cn-e2b' });
    expect(chooseReleaseProvider({ ...cnDefault, hasMounts: true, requested: 'cn-e2b' })).toEqual({ ok: false, provider: 'cn-e2b' });
  });

  test('mounts with platinum not configured are refused when default provider lacks volumes', () => {
    expect(chooseReleaseProvider({ platinumEnabled: false, platformDefault: 'cn-e2b', hasMounts: true, previous: 'daytona' }))
      .toEqual({ ok: false, provider: 'cn-e2b' });
    expect(chooseReleaseProvider({ platinumEnabled: false, platformDefault: 'cn-e2b', hasMounts: true }))
      .toEqual({ ok: false, provider: 'cn-e2b' });
    expect(chooseReleaseProvider({ ...base, platinumEnabled: false, hasMounts: true }))
      .toEqual({ ok: true, provider: 'platinum' });
  });

  test('no mounts with platinum as platformDefault takes platinum (backward compatible)', () => {
    expect(chooseReleaseProvider({ ...base, hasMounts: false })).toEqual({ ok: true, provider: 'platinum' });
    expect(chooseReleaseProvider({ ...base, hasMounts: false, previous: 'daytona' })).toEqual({ ok: true, provider: 'platinum' });
  });

  test('no mounts with cn-e2b as platformDefault does NOT force platinum even when platinum is enabled', () => {
    expect(chooseReleaseProvider({ ...cnDefault, hasMounts: false })).toEqual({ ok: true, provider: null });
    expect(chooseReleaseProvider({ ...cnDefault, hasMounts: false, previous: 'cn-e2b' })).toEqual({ ok: true, provider: 'cn-e2b' });
    expect(chooseReleaseProvider({ ...cnDefault, hasMounts: false, previous: 'platinum' })).toEqual({ ok: true, provider: 'platinum' });
  });

  test('platinum not configured: an existing App keeps its provider, a new App gets the platform default (null)', () => {
    const off = { ...base, platinumEnabled: false, hasMounts: false };
    expect(chooseReleaseProvider({ ...off, previous: 'daytona' })).toEqual({ ok: true, provider: 'daytona' });
    expect(chooseReleaseProvider({ ...off, previous: 'platinum' })).toEqual({ ok: true, provider: 'platinum' });
    expect(chooseReleaseProvider(off)).toEqual({ ok: true, provider: null });
  });

  test('honors custom providerSupportsVolumes predicate when provided', () => {
    expect(
      chooseReleaseProvider({
        platinumEnabled: false,
        platformDefault: 'cn-e2b',
        hasMounts: true,
        previous: 'cn-e2b',
        providerSupportsVolumes: (p) => p === 'cn-e2b',
      }),
    ).toEqual({ ok: true, provider: 'cn-e2b' });
  });
});
