import { describe, expect, test } from 'bun:test';

import en from '../../../translations/en.json';
import { mfaChallengeCopyKeys } from './mfa-step-up';

describe('mfaChallengeCopyKeys (Gap #7 /admin/git 2FA clarity)', () => {
  test('uses adminConsole-specific copy explaining instance-wide 2FA requirement when no factor is enrolled', () => {
    const keys = mfaChallengeCopyKeys({
      noFactor: true,
      dismissible: true,
      context: 'adminConsole',
    });
    expect(keys).toEqual({
      titleKey: 'adminNoFactorTitle',
      descriptionKey: 'adminNoFactorDescription',
    });
    const mfaCopy = en.mfaStepUp as Record<string, string>;
    expect(mfaCopy[keys.titleKey]).toContain('Admin console');
    expect(mfaCopy[keys.descriptionKey]).toContain('GitHub App');
  });

  test('uses adminConsole verification copy when a verified TOTP factor is enrolled', () => {
    const keys = mfaChallengeCopyKeys({
      noFactor: false,
      dismissible: true,
      context: 'adminConsole',
    });
    expect(keys).toEqual({
      titleKey: 'adminTitle',
      descriptionKey: 'adminDescription',
    });
    const mfaCopy = en.mfaStepUp as Record<string, string>;
    expect(mfaCopy[keys.descriptionKey]).toContain('2FA');
  });

  test('preserves default copy keys for non-admin step-up and sign-in gate', () => {
    expect(mfaChallengeCopyKeys({ noFactor: true, dismissible: true })).toEqual({
      titleKey: 'noFactorTitle',
      descriptionKey: 'noFactorDescription',
    });
    expect(mfaChallengeCopyKeys({ noFactor: false, dismissible: true })).toEqual({
      titleKey: 'title',
      descriptionKey: 'actionDescription',
    });
    expect(mfaChallengeCopyKeys({ noFactor: false, dismissible: false })).toEqual({
      titleKey: 'title',
      descriptionKey: 'gateDescription',
    });
  });
});
