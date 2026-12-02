import { describe, expect, test } from 'bun:test';

import { config } from '../../config';
import {
  computeMeteringSpec,
  resolveAttemptResourceSpec,
  resolveDefaultSandboxMemoryGb,
} from './session-sandbox';

describe('KORTIX_SANDBOX_DEFAULT_MEMORY_GB and resourceSpec sizing', () => {
  test('config defaults KORTIX_SANDBOX_DEFAULT_MEMORY_GB to 4', () => {
    expect(config.KORTIX_SANDBOX_DEFAULT_MEMORY_GB).toBe(4);
  });

  test('resolveDefaultSandboxMemoryGb returns 4 by default and honors 1..32 overrides', () => {
    expect(resolveDefaultSandboxMemoryGb(undefined)).toBe(4);
    expect(resolveDefaultSandboxMemoryGb(0)).toBe(4);
    expect(resolveDefaultSandboxMemoryGb(33)).toBe(4);
    expect(resolveDefaultSandboxMemoryGb(2)).toBe(2);
    expect(resolveDefaultSandboxMemoryGb(8)).toBe(8);
  });

  test('resolveAttemptResourceSpec returns undefined at default 4 GB so template specs stay untouched', () => {
    expect(resolveAttemptResourceSpec({ cpu: 2, memoryGb: 4, diskGb: 20 }, 4)).toBeUndefined();
    expect(resolveAttemptResourceSpec(null, 4)).toBeUndefined();
  });

  test('resolveAttemptResourceSpec overrides memoryGb when configured != 4', () => {
    expect(resolveAttemptResourceSpec({ cpu: 2, memoryGb: 4, diskGb: 20 }, 2)).toEqual({
      cpuCores: 2,
      memoryGb: 2,
      diskGb: 20,
    });
    expect(resolveAttemptResourceSpec(undefined, 2)).toEqual({
      cpuCores: 2,
      memoryGb: 2,
      diskGb: 20,
    });
  });

  test('computeMeteringSpec matches overridden memoryGb and keeps image/template spec at default 4 GB', () => {
    expect(computeMeteringSpec({ cpu: 2, memoryGb: 4, diskGb: 20 }, null, 2)).toEqual({
      cpuCores: 2,
      memoryGb: 2,
      diskGb: 20,
      gpuCount: 0,
    });
    expect(computeMeteringSpec({ cpu: 4, memoryGb: 8, diskGb: 40 }, null, 4)).toEqual({
      cpuCores: 4,
      memoryGb: 8,
      diskGb: 40,
      gpuCount: 0,
    });
  });
});
