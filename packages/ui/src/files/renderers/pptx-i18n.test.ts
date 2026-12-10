import { describe, expect, test } from 'bun:test';
import { translationsEn } from 'pptx-react-viewer/i18n';
import { getPptxI18n } from './pptx-i18n';
import translationsZh from './pptx-translations-zh.json';

describe('pptx-i18n', () => {
  test('provides a complete Simplified Chinese map covering every translationsEn key', () => {
    const enKeys = Object.keys(translationsEn);
    const zhKeys = Object.keys(translationsZh);
    expect(zhKeys.length).toBe(enKeys.length);
    for (const key of enKeys) {
      expect(typeof (translationsZh as Record<string, string>)[key]).toBe('string');
      expect((translationsZh as Record<string, string>)[key]?.length).toBeGreaterThan(0);
    }
  });

  test('returns Chinese viewer labels under zh locales and preserves read-only blank overrides', () => {
    const zhI18n = getPptxI18n('zh-CN');
    expect(zhI18n.language).toBe('zh');
    expect(zhI18n.t('pptx.statusBar.slideOf', { current: 2, total: 10 })).toBe(
      '第 2 张幻灯片，共 10 张',
    );
    expect(zhI18n.t('pptx.statusBar.zoomToFit')).toBe('适应窗口大小');
    expect(zhI18n.t('pptx.statusBar.allSaved')).toBe('');
    expect(zhI18n.t('pptx.statusBar.language')).toBe('');
  });

  test('defaults to English when locale is omitted or non-zh', () => {
    const enI18n = getPptxI18n('en');
    expect(enI18n.language).toBe('en');
    expect(enI18n.t('pptx.statusBar.slideOf', { current: 2, total: 10 })).toBe('Slide 2 of 10');
    expect(enI18n.t('pptx.statusBar.allSaved')).toBe('');
  });
});
