import { afterEach, describe, expect, test } from 'bun:test';
import {
  mergeDesktopAllowedHosts,
  resolveCnE2bConfig,
  type CnSandboxPreset,
} from './cn-e2b-presets';

const SAVED_ENV = {
  CN_SANDBOX_WS_ROTATE_MS: process.env.CN_SANDBOX_WS_ROTATE_MS,
};

afterEach(() => {
  if (SAVED_ENV.CN_SANDBOX_WS_ROTATE_MS === undefined) {
    delete process.env.CN_SANDBOX_WS_ROTATE_MS;
  } else {
    process.env.CN_SANDBOX_WS_ROTATE_MS = SAVED_ENV.CN_SANDBOX_WS_ROTATE_MS;
  }
});

describe('cn-e2b presets', () => {
  test('aliyun-acs defaults match Hangzhou ACS Express PoC constraints', () => {
    delete process.env.CN_SANDBOX_WS_ROTATE_MS;
    const cfg = resolveCnE2bConfig({
      preset: 'aliyun-acs',
      region: 'cn-hangzhou',
      apiUrl: '',
      domain: '',
    });
    expect(cfg.preset).toBe('aliyun-acs');
    expect(cfg.region).toBe('cn-hangzhou');
    expect(cfg.domain).toBe('cn-hangzhou.sandbox.aliyuncs.com');
    expect(cfg.apiUrl).toBe('https://api.cn-hangzhou.sandbox.aliyuncs.com');
    expect(cfg.wsMaxLifetimeMs).toBe(58_000);
    expect(cfg.wsProactiveRotateMs).toBe(48_000);
    expect(cfg.stripAttachmentDisposition).toBe(true);
    expect(cfg.defaultCpu).toBe(4);
    expect(cfg.defaultMemoryGb).toBe(8);
    expect(cfg.defaultDiskGb).toBe(20);
  });

  test('all 8 documented presets resolve without throwing', () => {
    delete process.env.CN_SANDBOX_WS_ROTATE_MS;
    const presets: CnSandboxPreset[] = [
      'aliyun-acs',
      'tencent-ags',
      'ppio',
      'huawei-agentsphere',
      'baidu-ax',
      'ucloud',
      'cubesandbox',
      'custom',
    ];
    for (const preset of presets) {
      const cfg = resolveCnE2bConfig({
        preset,
        apiUrl: preset === 'custom' ? 'https://api.custom.local' : '',
        domain: preset === 'custom' ? 'custom.local' : '',
        region: preset === 'aliyun-acs' ? 'cn-hangzhou' : '',
      });
      expect(cfg.preset).toBe(preset);
      expect(cfg.apiUrl.startsWith('https://api.')).toBe(true);
      expect(cfg.domain.length).toBeGreaterThan(0);
      if (preset !== 'aliyun-acs') {
        expect(cfg.stripAttachmentDisposition).toBe(false);
        expect(cfg.wsProactiveRotateMs).toBe(0);
      }
    }
  });

  test('non-aliyun preset honors explicit wsProactiveRotateMs override', () => {
    const cfg = resolveCnE2bConfig({
      preset: 'tencent-ags',
      wsProactiveRotateMs: 45_000,
    });
    expect(cfg.wsProactiveRotateMs).toBe(45_000);
  });

  test('mergeDesktopAllowedHosts preserves defaults and appends .<domain> once', () => {
    expect(mergeDesktopAllowedHosts(undefined, 'cn-hangzhou.sandbox.aliyuncs.com')).toBe(
      '.aec.local,.daytonaproxy01.net,.cn-hangzhou.sandbox.aliyuncs.com',
    );
    expect(
      mergeDesktopAllowedHosts(
        '.aec.local,.cn-hangzhou.sandbox.aliyuncs.com',
        'cn-hangzhou.sandbox.aliyuncs.com',
      ),
    ).toBe('.aec.local,.cn-hangzhou.sandbox.aliyuncs.com');
  });
});
