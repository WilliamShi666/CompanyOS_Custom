import { describe, expect, test } from 'bun:test';
import { HARNESS_IDS } from '@kortix/sdk';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { HarnessIcon } from './harness-icon';

describe('HarnessIcon', () => {
  test('renders distinct SVG brand marks with data-harness-icon for all 6 canonical harnesses', () => {
    const renderedPaths = new Set<string>();

    for (const harness of HARNESS_IDS) {
      const html = renderToStaticMarkup(createElement(HarnessIcon, { harness }));
      expect(html).toContain(`data-harness-icon="${harness}"`);
      expect(html).toContain('<svg');
      expect(html).toContain('<path');

      const svgMatch = html.match(/<svg[\s\S]*<\/svg>/);
      expect(svgMatch).not.toBeNull();
      // Normalize React's per-instance useId() gradient IDs (e.g. Codex) before comparing distinctness.
      const normalizedSvg = svgMatch![0].replace(/url\(#[^)]+\)|id="[^"]+"/g, 'GRADIENT_ID');
      renderedPaths.add(normalizedSvg);
    }

    expect(renderedPaths.size).toBe(HARNESS_IDS.length);
  });

  test('forwards custom size classes to the rendered icon', () => {
    const html = renderToStaticMarkup(
      createElement(HarnessIcon, { harness: 'pi-minimal', className: 'size-5' }),
    );
    expect(html).toContain('data-harness-icon="pi-minimal"');
    expect(html).toContain('size-5');
  });
});
