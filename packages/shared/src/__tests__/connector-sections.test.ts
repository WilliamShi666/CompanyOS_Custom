import { describe, expect, test } from 'bun:test';
import { CURATED_SECTIONS, OTHER, sectionTitle } from '../connector-sections';

describe('connector section localization', () => {
  test('returns clean English titles for all 11 curated sections and Other', () => {
    expect(CURATED_SECTIONS).toHaveLength(11);
    expect(sectionTitle('productivity', 'en')).toBe('Productivity');
    expect(sectionTitle('china-ecosystem', 'en')).toBe('China Ecosystem');
    expect(sectionTitle('operations', 'en')).toBe('Operations');
    expect(sectionTitle('finance', 'en')).toBe('Finance');
    expect(sectionTitle('data-analytics', 'en')).toBe('Data & analytics');
    expect(sectionTitle('communication', 'en')).toBe('Communication');
    expect(sectionTitle('sales-marketing', 'en')).toBe('Sales & marketing');
    expect(sectionTitle('customer-support', 'en')).toBe('Customer support');
    expect(sectionTitle('commerce', 'en')).toBe('Commerce');
    expect(sectionTitle('content-design', 'en')).toBe('Content & design');
    expect(sectionTitle('developer-tools', 'en')).toBe('Developer tools');
    expect(sectionTitle(OTHER, 'en')).toBe('Other');
    expect(sectionTitle('china-ecosystem')).toBe('China Ecosystem');
  });

  test('returns Simplified Chinese titles for all 11 curated sections and Other under zh locales', () => {
    for (const locale of ['zh', 'zh-CN', 'zh-Hans']) {
      expect(sectionTitle('productivity', locale)).toBe('效率工具');
      expect(sectionTitle('china-ecosystem', locale)).toBe('中国生态');
      expect(sectionTitle('operations', locale)).toBe('运营管理');
      expect(sectionTitle('finance', locale)).toBe('财务金融');
      expect(sectionTitle('data-analytics', locale)).toBe('数据分析');
      expect(sectionTitle('communication', locale)).toBe('沟通协作');
      expect(sectionTitle('sales-marketing', locale)).toBe('销售与营销');
      expect(sectionTitle('customer-support', locale)).toBe('客户支持');
      expect(sectionTitle('commerce', locale)).toBe('电商零售');
      expect(sectionTitle('content-design', locale)).toBe('内容与设计');
      expect(sectionTitle('developer-tools', locale)).toBe('开发者工具');
      expect(sectionTitle(OTHER, locale)).toBe('其他');
    }
  });

  test('never exposes bilingual parenthesis concatenation in china-ecosystem', () => {
    expect(sectionTitle('china-ecosystem', 'en')).not.toContain('(');
    expect(sectionTitle('china-ecosystem', 'zh')).not.toContain('China Ecosystem');
  });

  test('falls back to humanizeCategory for unknown section keys', () => {
    expect(sectionTitle('custom_tools', 'zh')).toBe('Custom tools');
    expect(sectionTitle('custom_tools', 'en')).toBe('Custom tools');
  });
});
