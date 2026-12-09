import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HARNESS_IDS, HARNESS_REGISTRY, type HarnessId } from '@kortix/sdk';
import {
  HARNESS_REGISTRY as CONTRACT_HARNESS_REGISTRY,
  validateHarnessOptions,
} from '../../../../api-contract/src/harness-registry';
import { Window } from 'happy-dom';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Container, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';

const windowObject = new Window({ url: 'http://localhost/', width: 1280, height: 800 });
const keys = [
  'window',
  'document',
  'navigator',
  'customElements',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'IS_REACT_ACT_ENVIRONMENT',
  'Event',
  'CustomEvent',
  'FocusEvent',
  'KeyboardEvent',
  'MouseEvent',
  'PointerEvent',
  ...Object.getOwnPropertyNames(windowObject).filter((k) => /^[A-Z]/.test(k) && !(k in globalThis)),
];
const originals = keys.map((k) => ({ k, d: Object.getOwnPropertyDescriptor(globalThis, k) }));
const overrides: Record<string, unknown> = {
  window: windowObject,
  document: windowObject.document,
  getComputedStyle: windowObject.getComputedStyle.bind(windowObject),
  requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
};
for (const k of keys) {
  const value = k in overrides ? overrides[k] : Reflect.get(windowObject, k);
  if (value !== undefined) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
}
afterAll(() => {
  for (const { k, d } of originals) {
    if (d) Object.defineProperty(globalThis, k, d);
    else Reflect.deleteProperty(globalThis, k);
  }
  windowObject.happyDOM.abort();
});

// Imported after happy-dom globals exist so Base UI popover portals mount properly.
const { TooltipProvider } = await import('../../primitives/tooltip');
const { IntlTestProvider } = await import('../../test-utils/intl');
const {
  compactHarnessOptions,
  countActiveHarnessOptions,
  filterModelsForHarness,
  HARNESS_CHOICES,
  HarnessOptionsPopover,
  HarnessSelector,
  LOCKED_HARNESS_TOOLTIP,
  pickCompatibleModelForHarness,
} = await import('./harness-selector');
type HarnessOptions = import('./harness-selector').HarnessOptions;

const EN_MESSAGES = JSON.parse(
  readFileSync(
    join(import.meta.dir, '../../../../../apps/web/translations/en.json'),
    'utf8',
  ),
) as Record<string, unknown>;
const ZH_MESSAGES = JSON.parse(
  readFileSync(
    join(import.meta.dir, '../../../../../apps/web/translations/zh.json'),
    'utf8',
  ),
) as Record<string, unknown>;

const roots: Root[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  windowObject.document.body.innerHTML = '';
});

function wrap(node: ReactNode, locale: 'en' | 'zh' = 'en') {
  return createElement(
    IntlTestProvider,
    { locale, messages: (locale === 'zh' ? ZH_MESSAGES : EN_MESSAGES) as never, children: null },
    createElement(TooltipProvider, null, node),
  );
}

async function mount(node: ReactNode, locale: 'en' | 'zh' = 'en') {
  const host = windowObject.document.createElement('div');
  windowObject.document.body.appendChild(host);
  const root = createRoot(host as unknown as Container);
  roots.push(root);
  await act(async () => root.render(wrap(node, locale)));
  return windowObject.document.body;
}

async function until(done: () => boolean): Promise<boolean> {
  for (let hop = 0; hop < 50 && !done(); hop++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  return done();
}

describe('model compatibility filtering for harnesses', () => {
  const models = [
    {
      providerID: 'anthropic',
      modelID: 'claude-sonnet',
      modelName: 'Claude Sonnet',
      wire_apis: ['anthropic-messages'],
      enabled: true,
      available: true,
    },
    {
      providerID: 'openai',
      modelID: 'gpt-5',
      modelName: 'GPT-5',
      wire_apis: ['openai-responses'],
      enabled: true,
      available: true,
    },
    {
      providerID: 'deepseek',
      modelID: 'deepseek-reasoner',
      modelName: 'DeepSeek Reasoner',
      wire_apis: ['openai-chat'],
      enabled: true,
      available: true,
    },
    {
      providerID: 'custom',
      modelID: 'legacy-no-wire',
      modelName: 'Legacy Model',
      enabled: true,
      available: true,
    },
  ];

  test('filters models by wire_apis when present and preserves fallback models without wire_apis', () => {
    const claudeCodeModels = filterModelsForHarness(models, 'claude-code').map((m) => m.modelID);
    expect(claudeCodeModels).toEqual(['claude-sonnet', 'legacy-no-wire']);

    const codexModels = filterModelsForHarness(models, 'codex').map((m) => m.modelID);
    expect(codexModels).toEqual(['gpt-5', 'legacy-no-wire']);

    const deepseekModels = filterModelsForHarness(models, 'deepseek-harness').map((m) => m.modelID);
    expect(deepseekModels).toEqual(['gpt-5', 'deepseek-reasoner', 'legacy-no-wire']);
  });

  test('pickCompatibleModelForHarness keeps compatible model and switches incompatible model', () => {
    expect(
      pickCompatibleModelForHarness(
        models,
        { providerID: 'anthropic', modelID: 'claude-sonnet' },
        'claude-code',
      ),
    ).toEqual({ providerID: 'anthropic', modelID: 'claude-sonnet' });

    expect(
      pickCompatibleModelForHarness(
        models,
        { providerID: 'anthropic', modelID: 'claude-sonnet' },
        'codex',
      ),
    ).toEqual({ providerID: 'openai', modelID: 'gpt-5' });
  });

  test('pickCompatibleModelForHarness returns null when no compatible model is runnable', () => {
    const unoffered = [
      {
        providerID: 'kortix',
        modelID: 'anthropic/claude-sonnet',
        modelName: 'Claude Sonnet',
        wire_apis: ['anthropic-messages'],
        enabled: false,
        available: true,
      },
      {
        providerID: 'kortix',
        modelID: 'openai/gpt-5',
        modelName: 'GPT-5',
        wire_apis: ['openai-responses'],
        enabled: true,
        available: false,
      },
    ];
    expect(pickCompatibleModelForHarness(unoffered, undefined, 'pi')).toBeNull();
    expect(pickCompatibleModelForHarness(unoffered, null, 'codex')).toBeNull();
  });
});

describe('HarnessSelector and HarnessOptionsPopover', () => {
  test('lists all 6 canonical harnesses from HARNESS_IDS with subtitles', () => {
    expect(HARNESS_CHOICES.map((c) => c.id)).toEqual([...HARNESS_IDS]);
    for (const id of HARNESS_IDS) {
      const choice = HARNESS_CHOICES.find((c) => c.id === id);
      expect(choice?.displayName).toBe(HARNESS_REGISTRY[id].displayName);
      expect(choice?.subtitle.length).toBeGreaterThan(0);
    }
  });

  test('renders locked pill with read-only tooltip label and optional start-new callback', async () => {
    const html = renderToStaticMarkup(
      wrap(createElement(HarnessSelector, { harness: 'codex', locked: true })),
    );
    expect(html).toContain('Codex');
    expect(html).toContain('data-harness-locked="true"');
    expect(html).toContain(LOCKED_HARNESS_TOOLTIP);

    const started: HarnessId[] = [];
    const body = await mount(
      createElement(HarnessSelector, {
        harness: 'claude-code',
        locked: true,
        onStartNewWithHarness: (id) => started.push(id),
      }),
    );
    const trigger = body.querySelector('[data-testid="harness-selector-locked"]') as HTMLButtonElement | null;
    expect(trigger?.textContent).toContain('Claude Code');
    await act(async () => trigger?.click());
    await until(() =>
      [...body.querySelectorAll('button')].some((b) => b.textContent?.includes('Codex')),
    );
    const codexButton = [...body.querySelectorAll('button')].find((b) => b.textContent?.includes('Codex'));
    expect(codexButton).toBeDefined();
    await act(async () => codexButton?.click());
    expect(started).toEqual(['codex']);
  });

  test('unlocked selector opens list of 6 harnesses and options popover updates harness_options', async () => {
    const pickedHarnesses: HarnessId[] = [];
    let options: HarnessOptions = {};
    const body = await mount(
      createElement(HarnessSelector, {
        harness: 'pi',
        onSelect: (next) => {
          pickedHarnesses.push(next);
        },
        harnessOptions: options,
        onHarnessOptionsChange: (next) => {
          options = next;
        },
      }),
    );

    const trigger = body.querySelector('[data-testid="harness-selector-trigger"]') as HTMLButtonElement | null;
    expect(trigger?.textContent).toContain('PI');
    const piMinimalHtml = renderToStaticMarkup(
      wrap(createElement(HarnessSelector, { harness: 'pi-minimal' })),
    );
    expect(piMinimalHtml).toContain('PI Minimal');
    await act(async () => trigger?.click());
    await until(() => body.querySelectorAll('[role="option"]').length === HARNESS_IDS.length);

    const optionButtons = [...body.querySelectorAll('[role="option"]')];
    expect(optionButtons.map((el) => el.getAttribute('data-harness-option'))).toEqual([...HARNESS_IDS]);

    const toggle = body.querySelector('[data-testid="harness-options-toggle"]') as HTMLButtonElement | null;
    await act(async () => toggle?.click());
    const separateBtn = [...body.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Separate sandboxes'),
    );
    expect(separateBtn).toBeDefined();
    await act(async () => separateBtn?.click());
    expect(options.subagent_isolation).toBe('separate');

    const codexOpt = body.querySelector('[data-harness-option="codex"]') as HTMLButtonElement | null;
    await act(async () => codexOpt?.click());
    expect(pickedHarnesses).toEqual(['codex']);
  });

  test('HarnessOptionsPopover renders harness-specific controls and counts active overrides', () => {
    const codexHtml = renderToStaticMarkup(
      wrap(
        createElement(HarnessOptionsPopover, {
          harness: 'codex',
          options: { subagent_isolation: 'same', reasoning_effort: 'high' },
          onChange: () => {},
        }),
      ),
    );
    expect(codexHtml).toContain('Subagent isolation');
    expect(codexHtml).toContain('Reasoning effort');
    expect(codexHtml).toContain('Sandbox mode');
    expect(countActiveHarnessOptions('codex', { subagent_isolation: 'same', reasoning_effort: 'high' })).toBe(2);

    const claudeHtml = renderToStaticMarkup(
      wrap(
        createElement(HarnessOptionsPopover, {
          harness: 'claude-code',
          options: { permission_mode: 'acceptEdits' },
          onChange: () => {},
        }),
      ),
    );
    expect(claudeHtml).toContain('Permission mode');

    const deepseekHtml = renderToStaticMarkup(
      wrap(
        createElement(HarnessOptionsPopover, {
          harness: 'deepseek-harness',
          options: { mode: 'code', plugins: ['dsh-agent-teams'] },
          onChange: () => {},
        }),
      ),
    );
    expect(deepseekHtml).toContain('Standard');
    expect(deepseekHtml).toContain('Code');
    expect(deepseekHtml).toContain('Minimal');
    expect(deepseekHtml).toContain('Creator');
    expect(deepseekHtml).toContain('Agent Teams');
    expect(deepseekHtml).toContain('Billion Context');
    expect(deepseekHtml).toContain('data-deepseek-plugin="dsh-agent-teams"');
    expect(deepseekHtml).toContain('data-deepseek-plugin="billion-context"');
    expect(deepseekHtml).not.toContain('Reasoner');
    expect(deepseekHtml).not.toContain('>Chat<');
    expect(countActiveHarnessOptions('deepseek-harness', { mode: 'standard' })).toBe(0);
    expect(countActiveHarnessOptions('deepseek-harness', { mode: 'code' })).toBe(1);
    expect(
      countActiveHarnessOptions('deepseek-harness', {
        mode: 'code',
        plugins: ['dsh-agent-teams', 'billion-context'],
      }),
    ).toBe(3);
    expect(compactHarnessOptions({ subagent_isolation: 'separate', mode: undefined, plugins: [] })).toEqual({
      subagent_isolation: 'separate',
    });
  });

  test('every selectable option chip in HarnessOptionsPopover parses cleanly with API strict optionsSchema', async () => {
    for (const harness of HARNESS_IDS) {
      let current: HarnessOptions = {};
      const body = await mount(
        createElement(HarnessOptionsPopover, {
          harness,
          options: current,
          onChange: (next) => {
            current = next;
          },
        }),
      );
      const buttons = [...body.querySelectorAll('[data-testid="harness-options-panel"] button')] as unknown as HTMLButtonElement[];
      expect(buttons.length).toBeGreaterThanOrEqual(3);
      for (const button of buttons) {
        await act(async () => button.click());
        const compacted = compactHarnessOptions(current) ?? {};
        const validated = validateHarnessOptions(harness, compacted);
        expect(validated.success).toBe(true);
        const strictParse = CONTRACT_HARNESS_REGISTRY[harness].optionsSchema.safeParse(compacted);
        expect(strictParse.success).toBe(true);
      }
    }
  });

  test('codex and claude-code exclude removed invalid option choices', () => {
    const codexHtml = renderToStaticMarkup(
      wrap(
        createElement(HarnessOptionsPopover, {
          harness: 'codex',
          options: {},
          onChange: () => {},
        }),
      ),
    );
    expect(codexHtml).not.toContain('X-High');
    expect(codexHtml).not.toContain('Read-only');

    const claudeHtml = renderToStaticMarkup(
      wrap(
        createElement(HarnessOptionsPopover, {
          harness: 'claude-code',
          options: {},
          onChange: () => {},
        }),
      ),
    );
    expect(claudeHtml).not.toContain('Bypass');
  });

  test('locked selector toggles aria-expanded on click and triggers onStartNewWithHarness', async () => {
    const started: HarnessId[] = [];
    const body = await mount(
      createElement(HarnessSelector, {
        harness: 'pi',
        locked: true,
        onStartNewWithHarness: (id) => started.push(id),
      }),
    );
    const trigger = body.querySelector('[data-testid="harness-selector-locked"]') as HTMLButtonElement | null;
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
    await act(async () => trigger?.click());
    await until(() => trigger?.getAttribute('aria-expanded') === 'true');
    expect(trigger?.getAttribute('aria-expanded')).toBe('true');

    const hermesBtn = [...body.querySelectorAll('button')].find((b) => b.textContent?.includes('Hermes'));
    await act(async () => hermesBtn?.click());
    expect(started).toEqual(['hermes']);
  });

  test('unlocked selector updates +N active option count badge and respects disabled state', async () => {
    const htmlWithBadge = renderToStaticMarkup(
      wrap(
        createElement(HarnessSelector, {
          harness: 'codex',
          harnessOptions: { subagent_isolation: 'separate', reasoning_effort: 'high' },
          onHarnessOptionsChange: () => {},
        }),
      ),
    );
    expect(htmlWithBadge).toContain('+2');

    const body = await mount(
      createElement(HarnessSelector, {
        harness: 'pi',
        disabled: true,
      }),
    );
    const trigger = body.querySelector('[data-testid="harness-selector-trigger"]') as HTMLButtonElement | null;
    expect(trigger?.disabled).toBe(true);
    await act(async () => trigger?.click());
    expect(body.querySelectorAll('[role="option"]').length).toBe(0);
  });

  test('compactHarnessOptions strips empty and nullish values', () => {
    expect(compactHarnessOptions(undefined)).toBeUndefined();
    expect(compactHarnessOptions({})).toBeUndefined();
    expect(compactHarnessOptions({ mode: undefined })).toBeUndefined();
    expect(compactHarnessOptions({ subagent_isolation: 'same', reasoning_effort: 'low' })).toEqual({
      subagent_isolation: 'same',
      reasoning_effort: 'low',
    });
  });

  test('renders matching [data-harness-icon] in unlocked trigger, dropdown options, and locked pill across harnesses', async () => {
    const testedHarnesses: HarnessId[] = [
      'claude-code',
      'codex',
      'pi-minimal',
      'deepseek-harness',
      'hermes',
    ];

    let picked: HarnessId | null = null;
    const host = windowObject.document.createElement('div');
    windowObject.document.body.appendChild(host);
    const root = createRoot(host as unknown as Container);
    roots.push(root);

    const renderSelector = async (nextHarness: HarnessId) => {
      await act(async () =>
        root.render(
          wrap(
            createElement(HarnessSelector, {
              harness: nextHarness,
              onSelect: (next) => {
                picked = next;
              },
            }),
          ),
        ),
      );
    };

    await renderSelector('pi');
    const trigger = () =>
      windowObject.document.body.querySelector(
        '[data-testid="harness-selector-trigger"]',
      ) as HTMLButtonElement | null;
    expect(trigger()?.querySelector('[data-harness-icon="pi"] svg')).not.toBeNull();

    // Open dropdown and verify every option displays its own harness icon.
    await act(async () => trigger()?.click());
    await until(
      () => windowObject.document.body.querySelectorAll('[role="option"]').length === HARNESS_IDS.length,
    );
    for (const id of HARNESS_IDS) {
      const option = windowObject.document.body.querySelector(`[data-harness-option="${id}"]`);
      expect(option?.querySelector(`[data-harness-icon="${id}"] svg`)).not.toBeNull();
    }

    // Select each target harness through the dropdown and verify trigger + locked pill icons update.
    for (const id of testedHarnesses) {
      await act(async () => {
        const opt = windowObject.document.body.querySelector(
          `[data-harness-option="${id}"]`,
        ) as HTMLButtonElement | null;
        opt?.click();
      });
      expect(picked as HarnessId | null).toBe(id);
      await renderSelector(id);
      expect(trigger()?.querySelector(`[data-harness-icon="${id}"] svg`)).not.toBeNull();

      const lockedHtml = renderToStaticMarkup(
        wrap(createElement(HarnessSelector, { harness: id, locked: true })),
      );
      expect(lockedHtml).toContain(`data-harness-icon="${id}"`);

      const lockedPopoverHtml = renderToStaticMarkup(
        wrap(
          createElement(HarnessSelector, {
            harness: id,
            locked: true,
            onStartNewWithHarness: () => {},
          }),
        ),
      );
      expect(lockedPopoverHtml).toContain(`data-harness-icon="${id}"`);

      // Re-open dropdown for next selection.
      await act(async () => trigger()?.click());
      await until(
        () =>
          windowObject.document.body.querySelectorAll('[role="option"]').length === HARNESS_IDS.length,
      );
    }
  });
});

describe('Chinese localization for HarnessSelector and HarnessOptionsPopover', () => {
  test('renders Simplified Chinese labels and subtitles while preserving harness brand names in English', async () => {
    const body = await mount(
      createElement(HarnessSelector, {
        harness: 'codex',
        harnessOptions: { subagent_isolation: 'separate', reasoning_effort: 'high' },
        onSelect: () => {},
        onHarnessOptionsChange: () => {},
      }),
      'zh',
    );

    const trigger = body.querySelector('[data-testid="harness-selector-trigger"]') as HTMLButtonElement | null;
    expect(trigger?.textContent).toContain('Codex');
    expect(trigger?.getAttribute('aria-label')).toContain('运行引擎：Codex');

    await act(async () => trigger?.click());
    await until(() => body.querySelectorAll('[role="option"]').length === HARNESS_IDS.length);

    const listboxText = body.querySelector('[role="listbox"]')?.textContent ?? '';
    // All 6 brand names remain in English.
    for (const id of HARNESS_IDS) {
      expect(listboxText).toContain(HARNESS_REGISTRY[id].displayName);
    }
    // Subtitles are localized to Chinese.
    expect(listboxText).toContain('支持工具调用的全栈云端智能体');
    expect(listboxText).toContain('OpenAI 推理与沙箱命令行工具');
    expect(listboxText).toContain('DeepSeek 对话与推理循环');

    const toggle = body.querySelector('[data-testid="harness-options-toggle"]') as HTMLButtonElement | null;
    expect(toggle?.textContent).toContain('运行引擎选项');
    expect(toggle?.textContent).toContain('已设 2 项');
    await act(async () => toggle?.click());

    const panel = body.querySelector('[data-testid="harness-options-panel"]')?.textContent ?? '';
    expect(panel).toContain('子智能体隔离');
    expect(panel).toContain('独立沙箱');
    expect(panel).toContain('推理强度');
    expect(panel).toContain('沙箱模式');
    expect(panel).toContain('工作区可写');
  });

  test('renders Chinese options for claude-code and deepseek-harness and locked tooltip', () => {
    const lockedHtml = renderToStaticMarkup(
      wrap(createElement(HarnessSelector, { harness: 'pi', locked: true }), 'zh'),
    );
    expect(lockedHtml).toContain('PI');
    expect(lockedHtml).toContain('新建会话即可切换运行引擎');

    const claudeHtml = renderToStaticMarkup(
      wrap(
        createElement(HarnessOptionsPopover, {
          harness: 'claude-code',
          options: { permission_mode: 'acceptEdits' },
          onChange: () => {},
        }),
        'zh',
      ),
    );
    expect(claudeHtml).toContain('权限模式');
    expect(claudeHtml).toContain('自动接受编辑');
    expect(claudeHtml).toContain('规划模式');

    const deepseekHtml = renderToStaticMarkup(
      wrap(
        createElement(HarnessOptionsPopover, {
          harness: 'deepseek-harness',
          options: { mode: 'code', plugins: ['dsh-agent-teams'] },
          onChange: () => {},
        }),
        'zh',
      ),
    );
    expect(deepseekHtml).toContain('模式');
    expect(deepseekHtml).toContain('编程');
    expect(deepseekHtml).toContain('插件');
    expect(deepseekHtml).toContain('智能体团队');
    expect(deepseekHtml).toContain('超长上下文');
  });
});
