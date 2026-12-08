import { describe, expect, test } from 'bun:test';

import { FilePreviewType, previewFetchKind, previewReadsFromFile } from './preview-type';

describe('previewReadsFromFile', () => {
  test('images read from a cache file on both platforms', () => {
    expect(previewReadsFromFile(FilePreviewType.IMAGE, 'ios')).toBe(true);
    expect(previewReadsFromFile(FilePreviewType.IMAGE, 'android')).toBe(true);
  });

  test('a PDF reads from a file on iOS only (Android renders through pdf.js)', () => {
    expect(previewReadsFromFile(FilePreviewType.PDF, 'ios')).toBe(true);
    expect(previewReadsFromFile(FilePreviewType.PDF, 'android')).toBe(false);
  });

  test('DOCX and every non-blob type keep their current read', () => {
    expect(previewReadsFromFile(FilePreviewType.DOCX, 'ios')).toBe(false);
    expect(previewReadsFromFile(FilePreviewType.TEXT, 'ios')).toBe(false);
    for (const type of Object.values(FilePreviewType)) {
      if (previewReadsFromFile(type, 'ios')) expect(previewFetchKind(type)).toBe('blob');
    }
  });
});
