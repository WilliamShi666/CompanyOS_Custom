import { afterEach, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { UiStringsInput } from '../providers/ui-provider';

const win = new Window();
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
for (const key of [
  'window',
  'document',
  'navigator',
  'HTMLElement',
  'Element',
  'Node',
  'MutationObserver',
  'CustomEvent',
  'Event',
  'MouseEvent',
  'KeyboardEvent',
  'PointerEvent',
  'WheelEvent',
  'TouchEvent',
  'Touch',
  'DocumentFragment',
  'NodeFilter',
  'DOMRect',
  'HTMLInputElement',
  'sessionStorage',
  'localStorage',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
]) {
  const val = Reflect.get(win, key);
  if (val !== undefined) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: key === 'window' ? win : key === 'getComputedStyle' ? win.getComputedStyle.bind(win) : val,
    });
  }
}

if (!globalThis.ResizeObserver) {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as typeof globalThis.ResizeObserver;
}

mock.module('mermaid', () => ({
  default: {
    initialize: () => {},
    render: () => new Promise(() => {}),
  },
}));

mock.module('sonner', () => ({
  Toaster: () => null,
  toast: {
    success: () => {},
    error: () => {},
    warning: () => {},
    info: () => {},
    loading: () => {},
    promise: () => {},
    message: () => {},
    custom: (render: (id: string | number) => unknown) => {
      lastSonnerMarkup = renderToStaticMarkup(render('t-1') as React.ReactElement);
      return 't-1';
    },
    dismiss: () => {},
  },
}));

let lastSonnerMarkup = '';

const { UiProvider, defaultUiStrings } = await import('../providers/ui-provider');
const { TypeToConfirmDialog } = await import('./type-to-confirm-dialog');
const { Sidebar, SidebarRail, SidebarTrigger } = await import('./sidebar-panel');
const { SidebarProvider } = await import('./sidebar');
const { DataGrid } = await import('./data-grid');
const { PageSearchBar } = await import('./page-search-bar');
const { EmojiPicker } = await import('./emoji-picker');
const { MermaidRenderer } = await import('./mermaid-renderer');
const { GlyphPicker } = await import('./glyph-picker');
const { ProjectIconPicker } = await import('./project-icon-picker');
const { Breadcrumb, BreadcrumbEllipsis } = await import('./breadcrumb');
const { Card } = await import('./card');
const { InputGroupSearchClear } = await import('./input-group');
const { CommandRoot, CommandListCore } = await import('./command-core');
const { ToastClose, loadingToast } = await import('./toast');
const { createTranslator } = await import('../i18n');
const { builtinRoleDescriptor, roleValueLabel, customRole } = await import('../access/access/role-select');
const { changeKind, diffLayoutLabel, fileCount, proposedChangeState } = await import('../changes/change-vocabulary');
const { localizedCapabilityTabs } = await import('../internal/lib/capability-tab-routes');
const { localizedAccountNavGroups, localizedAccountPaneMeta } = await import('../internal/account-hub/sections');
const { getLocalizedReviewMeta } = await import('../workspace/review/review-meta');

const ZH_UI_STRINGS: UiStringsInput = {
  confirm: '确认',
  cancel: '取消',
  close: '关闭',
  commandPaletteTitle: '命令面板',
  commandPaletteDescription: '搜索要运行的命令…',
  clear: '清除',
  yes: '是',
  no: '否',
  copied: '已复制',
  dismiss: '忽略',
  searchPlaceholder: '搜索…',
  clearSearch: '清除搜索',
  typeToConfirmConsequencesTitle: '此操作将移除：',
  typeToConfirmPrompt: '请输入 {phrase} 以确认',
  typeToConfirmArmed: '已确认。{label} 现已启用。',
  typeToConfirmHint: '请输入准确名称以启用 {label}。',
  sidebarTitle: '侧边栏',
  sidebarDescription: '显示移动端侧边栏。',
  sidebarToggle: '切换侧边栏',
  sidebarResize: '调整侧边栏宽度',
  sidebarResizeHint: '拖动调整宽度 — 双击重置',
  emojiSearchLabel: '搜索表情',
  emojiSearchPlaceholder: '搜索表情…',
  emojiEmpty: '未找到与“{query}”匹配的表情',
  emojiListLabel: '表情',
  emojiPickPrompt: '选择一个表情',
  emojiSkinTone: '更改肤色',
  glyphYourBrand: '你的品牌',
  glyphColorLabel: '颜色：{color}',
  glyphCustomColor: '自定义颜色',
  glyphSearchLabel: '搜索图标',
  glyphSearchPlaceholder: '搜索图标…',
  glyphEmpty: '未找到与“{query}”匹配的图标',
  glyphHexColor: '十六进制颜色',
  glyphBackToPresets: '返回预设颜色',
  glyphSaturationBrightness: '饱和度与亮度',
  glyphHue: '色相',
  mermaidRenderErrorFallback: '图表渲染失败',
  mermaidRendering: '正在渲染 Mermaid 图表…',
  mermaidUnsupported: '不支持的图表类型（Mermaid 11.x 暂不支持）',
  mermaidRenderFailed: 'Mermaid 图表渲染失败',
  mermaidShowSource: '查看图表源码',
  mermaidCopySource: '复制源码',
  mermaidCopySourceLabel: '复制图表源码',
  mermaidFullscreen: '全屏',
  mermaidFullscreenLabel: '全屏查看图表',
  mermaidZoomIn: '放大',
  mermaidZoomOut: '缩小',
  mermaidRotate: '旋转',
  mermaidRotateLabel: '旋转图表',
  mermaidDiagramTitle: '图表',
  phoneSearchCountry: '搜索国家或地区…',
  phoneNoCountry: '未找到国家或地区。',
  imagePreviewTitle: '图片预览',
  imagePreviewClose: '关闭图片预览',
  iconPickerRemove: '移除图标',
  iconPickerIconsTab: '图标',
  iconPickerEmojisTab: '表情',
  breadcrumbLabel: '面包屑导航',
  breadcrumbMore: '更多',
  commandSuggestions: '建议',
  dataGridNoData: '暂无数据',
  dataGridNoMatchingRows: '没有匹配的行',
  toastClose: '关闭通知',
  toastCompleted: '已完成',
  toastErrorFallback: '发生错误',
};

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(async () => {
  if (root) {
    const current = root;
    root = null;
    await act(async () => current.unmount());
  }
  if (host) {
    host.remove();
    host = null;
  }
  win.document.body.innerHTML = '';
  lastSonnerMarkup = '';
});

async function mountNode(node: React.ReactNode) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root!.render(node));
  return host;
}

describe('@kortix/ui primitives UiStrings localization', () => {
  test('uses English defaults when UiProvider has no strings prop', () => {
    expect(defaultUiStrings.sidebarToggle).toBe('Toggle Sidebar');
    expect(defaultUiStrings.dataGridNoData).toBe('No data');
    expect(defaultUiStrings.searchPlaceholder).toBe('Search...');
    const html = renderToStaticMarkup(
      <>
        <PageSearchBar value="abc" onChange={() => {}} />
        <DataGrid rowData={[]} />
        <Breadcrumb>
          <BreadcrumbEllipsis />
        </Breadcrumb>
      </>,
    );
    expect(html).toContain('placeholder="Search..."');
    expect(html).toContain('aria-label="Clear search"');
    expect(html).toContain('>No data<');
    expect(html).toContain('aria-label="breadcrumb"');
    expect(html).toContain('>More<');
  });

  test('renders TypeToConfirmDialog in Chinese when UiStrings are provided', async () => {
    await mountNode(
      <UiProvider strings={ZH_UI_STRINGS}>
        <TypeToConfirmDialog
          open
          onOpenChange={() => {}}
          title="删除工作区？"
          description="此操作不可撤销。"
          consequences={['所有会话将被删除']}
          confirmPhrase="Acme"
          confirmLabel="删除工作区"
          onConfirm={() => {}}
        />
      </UiProvider>,
    );
    const bodyText = document.body.textContent ?? '';
    expect(bodyText).toContain('此操作将移除：');
    expect(bodyText).toContain('请输入 Acme 以确认');
    expect(bodyText).toContain('请输入准确名称以启用 删除工作区。');
    expect(bodyText).toContain('取消');
  });

  test('renders SidebarTrigger and SidebarRail in Chinese', () => {
    const html = renderToStaticMarkup(
      <UiProvider strings={ZH_UI_STRINGS}>
        <SidebarProvider defaultOpen>
          <Sidebar collapsible="offcanvas">
            <SidebarRail />
          </Sidebar>
          <SidebarTrigger />
        </SidebarProvider>
      </UiProvider>,
    );
    expect(html).toContain('>切换侧边栏<');
    expect(html).toContain('aria-label="调整侧边栏宽度"');
    expect(html).toContain('title="拖动调整宽度 — 双击重置"');
  });

  test('renders DataGrid empty state, PageSearchBar, Breadcrumb, Card, Command, InputGroup, ProjectIconPicker in Chinese', () => {
    const html = renderToStaticMarkup(
      <UiProvider strings={ZH_UI_STRINGS}>
        <DataGrid rowData={[]} />
        <PageSearchBar value="测试" onChange={() => {}} />
        <Breadcrumb>
          <BreadcrumbEllipsis />
        </Breadcrumb>
        <Card dismissible onDismiss={() => {}}>
          内容
        </Card>
        <InputGroupSearchClear />
        <CommandRoot>
          <CommandListCore />
        </CommandRoot>
        <ProjectIconPicker
          onEmojiSelect={() => {}}
          onGlyphSelect={() => {}}
          onRemove={() => {}}
        />
        <GlyphPicker color="grey" onColorChange={() => {}} onGlyphSelect={() => {}} />
        <ToastClose onDismiss={() => {}} />
      </UiProvider>,
    );
    expect(html).toContain('>暂无数据<');
    expect(html).toContain('placeholder="搜索…"');
    expect(html).toContain('aria-label="清除搜索"');
    expect(html).toContain('aria-label="面包屑导航"');
    expect(html).toContain('>更多<');
    expect(html).toContain('aria-label="忽略"');
    expect(html).toContain('aria-label="清除"');
    expect(html).toContain('aria-label="建议"');
    expect(html).toContain('>图标<');
    expect(html).toContain('>表情<');
    expect(html).toContain('aria-label="移除图标"');
    expect(html).toContain('aria-label="颜色：grey"');
    expect(html).toContain('aria-label="自定义颜色"');
    expect(html).toContain('placeholder="搜索图标…"');
    expect(html).toContain('aria-label="关闭通知"');
  });

  test('renders EmojiPicker in Chinese when mounted under UiProvider', async () => {
    const el = await mountNode(
      <UiProvider strings={ZH_UI_STRINGS}>
        <EmojiPicker onEmojiSelect={() => {}} />
      </UiProvider>,
    );
    const input = el.querySelector('input');
    expect(input?.getAttribute('aria-label')).toBe('搜索表情');
    expect(input?.getAttribute('placeholder')).toBe('搜索表情…');
    expect(el.textContent).toContain('选择一个表情');
  });

  test('renders MermaidRenderer loading & controls in Chinese', async () => {
    const el = await mountNode(
      <UiProvider strings={ZH_UI_STRINGS}>
        <MermaidRenderer chart={'graph TD\nstreaming'} isStreaming />
      </UiProvider>,
    );
    expect(el.textContent).toContain('正在渲染 Mermaid 图表…');
  });

  test('loadingToast uses synced Chinese toastCompleted string when mounted', async () => {
    await mountNode(
      <UiProvider strings={ZH_UI_STRINGS}>
        <div />
      </UiProvider>,
    );
    await loadingToast('处理中', Promise.resolve('ok'));
    expect(lastSonnerMarkup).toContain('>已完成<');
    expect(lastSonnerMarkup).toContain('aria-label="关闭通知"');
  });
});

describe('@kortix/ui static registries Chinese localization', () => {
  const zhMessages = {
    hardcodedUi: {
      i18nComplete: {
        // role-select
        text8b2085f74dfa: '管理员',
        text7788f20533ea: '自定义及其中的一切：每个智能体、技能 (Skill)、连接器、密钥和触发器。',
        text5b58e07ead9f: '自定义角色',
        // change-vocabulary
        text7117f0807129: '已编辑',
        textc2fed746cc0e: '堆叠视图',
        texta3d7b387c34d: '并排视图',
        text57dccc5db9b0: '等待你的操作',
        texte60f4a210767: '{count, plural, other {# 个文件}}',
        // capability-tab-routes
        text279b44d2ab4b: '智能体',
        text66d0f523a379: '技能 (Skill)',
        textc3d2e79ebdd0: '连接器',
        texte62f2148a64d: '触发器',
        textc08f99e3947d: '循环',
        textd17d2d78d76e: '模型',
        textd8707d411d99: '密钥',
        text91dba14806eb: '代码仓库',
        textaff0766a5290: '审核',
        text74a883a037bc: '设置',
        // account-hub/sections
        textd417aa16da36: '品牌',
        textb949c922b6ef: 'Git',
        text98aae8972102: 'API 密钥',
        textec5ba0abb717: '访问权限',
        text1044a4c056d0: '成员',
        text39bbb719fa2b: '群组',
        text04e2a9728af7: '工作区',
        textc25337055464: '角色',
        text999f23fcd7be: '身份',
        texte4d36f9a4e22: '审计日志',
        textb79cac926e0b: '帮助',
        text3ac8bbca9a74: '账单',
        textfa8ed0bdabdd: '计划',
        text8d59829c1e15: '使用情况',
        text9937c618d525: '有权访问此工作区的人员。',
        text1ff0d2da36a6: '此工作区的套餐、钱包和支出。',
        text36569109d4e5: '此工作区的费用和积分账本。',
        textff0149f3aca8: '用于 CI 和自动化的服务账号 API 密钥及其遵循的规则。',
        text593845e8cbad: '从你的身份提供商导入成员。',
        textf91c9658eeab: '读取工作区自身审计记录的权限。',
        textabdc14757167: '内置和自定义角色。可从“成员”和“工作区”中分配。',
        text61ff61757ef1: '此工作区中的访问机制。',
        text022186f89dba: '此工作区的名称和安全设置。',
        // review-meta
        textc0bf75bd78bf: '更改',
        text147fb813a251: '审批',
        textb2439bcb8dee: '输出',
        text289aff12b042: '问题',
        text7804f7a79a9e: '已完成',
        text74b6abdf5969: '需要你处理',
        textbd19c57b5482: '等待智能体处理',
        text87b42e40c2a2: '已批准',
        text10a92a8ad3ee: '请求修改',
        textaea4a04a8042: '已拒绝',
        text11a6767d5674: '完成',
        text9d74727714db: '已撤销',
        text424a2551d356: '已过期',
        text2975104784a4: 'Web',
        textb27fb38ba323: 'Slack',
        text6e293a8c009e: '等待中',
        text11b39c93777e: '智能体',
      },
    },
  };

  const tZh = createTranslator({
    locale: 'zh',
    messages: zhMessages,
    namespace: 'hardcodedUi.i18nComplete',
  });

  test('role-select localizes label, blurb, and custom role fallback', () => {
    const desc = builtinRoleDescriptor('project', 'manager', tZh);
    expect(desc?.label).toBe('管理员');
    expect(desc?.blurb).toContain('智能体');
    expect(desc?.blurb).toContain('技能 (Skill)');
    expect(roleValueLabel('project', customRole('missing'), [], tZh)).toBe('自定义角色');
  });

  test('change-vocabulary localizes kind, layout, state, and fileCount', () => {
    expect(changeKind('modified', tZh).label).toBe('已编辑');
    expect(diffLayoutLabel('unified', tZh)).toBe('堆叠视图');
    expect(diffLayoutLabel('split', tZh)).toBe('并排视图');
    expect(proposedChangeState('open', tZh).label).toBe('等待你的操作');
    expect(fileCount(3, tZh)).toBe('3 个文件');
  });

  test('capability-tab-routes localizes Settings tab alongside Agents & Skills', () => {
    const tabs = localizedCapabilityTabs(tZh);
    expect(tabs.find((t) => t.key === 'agent')?.label).toBe('智能体');
    expect(tabs.find((t) => t.key === 'skills')?.label).toBe('技能 (Skill)');
    expect(tabs.find((t) => t.key === 'config')?.label).toBe('设置');
  });

  test('account-hub/sections localizes API keys & Workspaces', () => {
    const groups = localizedAccountNavGroups(tZh);
    expect(groups[0]?.items.find((i) => i.id === 'tokens')?.label).toBe('API 密钥');
    expect(groups[1]?.items.find((i) => i.id === 'access-projects')?.label).toBe('工作区');
    const meta = localizedAccountPaneMeta(tZh);
    expect(meta.tokens?.title).toBe('API 密钥');
  });

  test('review-meta localizes SEGMENT_LABEL.waiting and SOURCE_META.agent', () => {
    const meta = getLocalizedReviewMeta(tZh);
    expect(meta.SEGMENT_LABEL.waiting).toBe('等待中');
    expect(meta.SOURCE_META.agent.label).toBe('智能体');
  });
});
