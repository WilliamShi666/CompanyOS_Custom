import { describe, expect, test } from 'bun:test';
import { previewStatePage, type PreviewState } from '../preview-state-page';

const ALL_STATES: PreviewState[] = [
  'signed-out',
  'forbidden',
  'unknown',
  'unavailable',
  'starting',
  'not-listening',
  'unreachable',
];

const BASE = {
  returnTo: 'https://dev-p8081-sbx-a.p.kortix.com/learn',
  frontendUrl: 'https://dev.kortix.com',
};

describe('previewStatePage zh localization', () => {
  test.each(ALL_STATES)('%s renders <html lang="zh"> and Simplified Chinese copy when locale=zh', (state) => {
    const html = previewStatePage({ ...BASE, state, port: 8081, locale: 'zh' });
    expect(html).toContain('<html lang="zh">');
    const titleMatch = html.match(/<title>(.*?)<\/title>/);
    expect(titleMatch?.[1]).toBeTruthy();
    expect(/[\u4e00-\u9fff]/.test(titleMatch![1]!)).toBe(true);
    const h1Match = html.match(/<h1>(.*?)<\/h1>/);
    expect(/[\u4e00-\u9fff]/.test(h1Match?.[1] ?? '')).toBe(true);
    const bodyMatch = html.match(/<p id="body">(.*?)<\/p>/);
    expect(/[\u4e00-\u9fff]/.test(bodyMatch?.[1] ?? '')).toBe(true);
    expect(html).toContain(`postMessage({ type: 'kortix:preview-state', state: "${state}" }, '*')`);
  });

  test('supports zh-CN locale tag and localizes interactive controls', () => {
    const signedOut = previewStatePage({ ...BASE, state: 'signed-out', locale: 'zh-CN' });
    expect(signedOut).toContain('<html lang="zh">');
    expect(signedOut).toContain('登录 Kortix');
    expect(signedOut).toContain('沙箱');

    const unreachable = previewStatePage({ ...BASE, state: 'unreachable', port: 3000, locale: 'zh-CN' });
    expect(unreachable).toContain('3000');
    expect(unreachable).toContain('>重试</button>');
  });

  test('preserves English default when locale is omitted or en', () => {
    const defaultHtml = previewStatePage({ ...BASE, state: 'starting', port: 8081 });
    expect(defaultHtml).toContain('<html lang="en">');
    expect(defaultHtml).toContain('<title>Starting the sandbox</title>');

    const enHtml = previewStatePage({ ...BASE, state: 'unreachable', port: 8081, locale: 'en-US' });
    expect(enHtml).toContain('<html lang="en">');
    expect(enHtml).toContain('>Try again</button>');
  });
});
