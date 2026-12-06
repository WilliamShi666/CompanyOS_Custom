import { describe, expect, test } from 'bun:test';
import {
  formatSandboxProvider,
  formatSandboxProviders,
  isLegacySandboxProvider,
  sandboxProviderRank,
  sortSandboxProviders,
} from './sandbox-providers';

describe('sandbox-providers UI metadata', () => {
  test('maps cn-e2b to Domestic Cloud (cn-e2b) and preserves Platinum/Daytona labels', () => {
    expect(formatSandboxProvider('cn-e2b')).toBe('Domestic Cloud (cn-e2b)');
    expect(formatSandboxProvider('platinum')).toBe('Platinum');
    expect(formatSandboxProvider('daytona')).toBe('Daytona');
    expect(formatSandboxProvider('e2b')).toBe('e2b');
  });

  test('marks only daytona as legacy and ranks Platinum first, cn-e2b before legacy', () => {
    expect(isLegacySandboxProvider('cn-e2b')).toBe(false);
    expect(isLegacySandboxProvider('platinum')).toBe(false);
    expect(isLegacySandboxProvider('daytona')).toBe(true);
    expect(sandboxProviderRank('platinum')).toBe(0);
    expect(sandboxProviderRank('cn-e2b')).toBe(1);
    expect(sandboxProviderRank('daytona')).toBe(2);
    expect(sortSandboxProviders(['daytona', 'cn-e2b', 'platinum'])).toEqual([
      'platinum',
      'cn-e2b',
      'daytona',
    ]);
    expect(formatSandboxProviders(['cn-e2b', 'platinum'])).toBe(
      'Platinum and Domestic Cloud (cn-e2b)',
    );
  });
});
