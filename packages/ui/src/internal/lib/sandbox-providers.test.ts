import { describe, expect, test } from 'bun:test';
import {
  formatSandboxProvider,
  formatSandboxProviders,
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

  test('ranks Platinum first and formats cn-e2b with Platinum', () => {
    expect(sandboxProviderRank('platinum')).toBe(0);
    expect(sandboxProviderRank('cn-e2b')).toBe(1);
    expect(sandboxProviderRank('daytona')).toBe(1);
    const sorted = sortSandboxProviders(['daytona', 'cn-e2b', 'platinum']);
    expect(sorted[0]).toBe('platinum');
    expect(sorted).toContain('cn-e2b');
    expect(sorted).toContain('daytona');
    expect(formatSandboxProviders(['cn-e2b', 'platinum'])).toBe(
      'Platinum and Domestic Cloud (cn-e2b)',
    );
  });
});
