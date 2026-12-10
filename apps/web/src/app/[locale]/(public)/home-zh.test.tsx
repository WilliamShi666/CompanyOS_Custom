import { describe, expect, mock, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { UiProvider } from '@kortix/ui';
import { useLocale, useTranslations } from '@/i18n/use-translations';
import zh from '../../../../translations/zh.json';

mock.module('@/features/providers/auth-provider', () => ({
  useAuth: () => ({
    user: null,
    isLoading: false,
    supabase: {},
    bootstrapError: null,
    retryAuth: () => undefined,
    signOut: () => Promise.resolve(),
  }),
}));

mock.module('next/navigation', () => ({
  useRouter: () => ({ replace: () => undefined, push: () => undefined }),
  usePathname: () => '/zh',
  useParams: () => ({ locale: 'zh' }),
  useSearchParams: () => new URLSearchParams(),
}));

mock.module('@/features/contact/request-demo-provider', () => ({
  useRequestDemo: () => () => undefined,
}));

mock.module('@/lib/use-cases-source', () => ({
  useCasesSource: {
    getPages: () => [
      {
        slugs: ['synthetic-report'],
        url: '/use-cases/synthetic-report',
        data: {
          title: 'Synthetic report',
          description: 'A test report',
          date: '2026-01-01',
          tags: ['Finance'],
          author: 'kortix',
        },
      },
      {
        slugs: ['synthetic-marketing'],
        url: '/use-cases/synthetic-marketing',
        data: {
          title: 'Synthetic SEO loop',
          description: 'A marketing loop',
          date: '2026-01-01',
          tags: ['Marketing'],
          author: 'kortix',
        },
      },
    ],
  },
}));

const { default: Home } = await import('./(marketing)/(home)/page');
const { AgentSetupCta } = await import('@/features/marketing/agent-setup/agent-setup-cta');
const { StepSourceOfTruth } = await import('@/features/marketing/how-it-work/step/step-source-of-truth');
const { StepConnectors } = await import('@/features/marketing/how-it-work/step/step-connectors');
const { StepModels } = await import('@/features/marketing/how-it-work/step/step-models');
const { StepComputer } = await import('@/features/marketing/how-it-work/step/step-computer');
const { StepApps } = await import('@/features/marketing/how-it-work/step/step-apps');

function renderZh(node: React.ReactNode): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="zh" messages={zh} onError={() => {}}>
      <UiProvider i18n={{ useTranslations, useLocale }}>
        {node}
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

describe('public home landing zh localization', () => {
  test('renders every Home section in Simplified Chinese with zero English leaks', () => {
    const html = renderZh(<Home />);

    // 1. Hero + walkthrough
    expect(html).toContain('面向 AI 原生企业的操作系统');
    expect(html).toContain('技能 (Skill)');
    expect(html).toContain('联系销售');
    expect(html).toContain('免费开始');
    expect(html).toContain('使用你的编程智能体完成配置');
    expect(html).toContain('面向团队的工作区与指挥中心');
    expect(html).toContain('沉默交易跟进');
    expect(html).toContain('新建会话');

    // 2. WorksWithStrip
    expect(html).toContain('Kortix 支持的模型与应用');

    // 3. CaseStudies
    expect(html).toContain('案例研究。');
    expect(html).toContain('运行在 CompanyOS 上的真实实践。');
    expect(html).toContain('作为单个 Kortix 工作区运行');

    // 4. PillarsBand
    expect(html).toContain('多人协作。公司即代码。自主可控。');
    expect(html).toContain('完全归你所有的 CompanyOS。');
    expect(html).toContain('共享智能体、技能 (Skill) 与记忆');
    expect(html).toContain('按工作区加密密钥');

    // 5. HowItWorksTabs
    expect(html).toContain('Kortix 如何运作。');
    expect(html).toContain('保持唯一可信数据源');
    expect(html).toContain('连接万物');
    expect(html).toContain('运行任意模型');
    expect(html).toContain('每个智能体都拥有专属计算机');
    expect(html).toContain('提出需求，即刻获得应用');

    // 6. FrameworkBand
    expect(html).toContain('为您的团队打造的工作区。');
    expect(html).toContain('底层即是智能体框架。');
    expect(html).toContain('查看架构');

    // 7. UseCasesBand
    expect(html).toContain('业务成果');
    expect(html).toContain('明确交付目标，智能体 24/7 自动执行。');
    expect(html).toContain('自主持续运转的 SEO 与 GEO 增长闭环。');
    expect(html).toContain('你');

    // 8. TrustBand
    expect(html).toContain('满足 IT 安全审查的全部要求。');
    expect(html).toContain('访问控制');
    expect(html).toContain('安全护栏');
    expect(html).toContain('完整审计追踪');
    expect(html).toContain('隔离计算环境');
    expect(html).toContain('单点登录');
    expect(html).toContain('无厂商锁定');
    expect(html).toContain('已通过 SOC 2 Type I 验证');
    expect(html).toContain('了解 Kortix 安全性');

    // 9. LandingFaqSection
    expect(html).toContain('大家最关心的问题。');
    expect(html).toContain('坦诚作答。');
    expect(html).toContain('还有其他问题？');
    expect(html).toContain('联系团队');
    expect(html).toContain('智能体实际运行在哪里？');

    // Verify no English leaks for localized Home sections
    const forbiddenEnglish = [
      'Talk to sales',
      'Start for free',
      'Set up with your coding agent',
      'Models and apps Kortix works with',
      'What runs on CompanyOS.',
      'The CompanyOS you own.',
      'Secrets encrypted per project',
      'How Kortix works.',
      'A framework underneath.',
      'Give it an outcome. Agents run it 24/7.',
      'Everything IT needs to say yes.',
      'Security at Kortix',
      'The questions people ask.',
      'Answered plainly.',
      'write to the team',
    ];
    for (const phrase of forbiddenEnglish) {
      expect(html).not.toContain(phrase);
    }
  });

  test('renders AgentSetupCta and all 5 HowItWorks step panels in Chinese under zh', () => {
    const setupHtml = renderZh(<AgentSetupCta source="homepage" />);
    expect(setupHtml).toContain('使用你的编程智能体完成配置');

    const sourceHtml = renderZh(<StepSourceOfTruth />);
    expect(sourceHtml).toContain('新增技能 (Skill)：周报生成');
    expect(sourceHtml).toContain('所有变更均归档至');

    const connHtml = renderZh(<StepConnectors />);
    expect(connHtml).toContain('你的智能体可直接协同');
    expect(connHtml).toContain('连接器密钥始终留在服务端');

    const modelsHtml = renderZh(<StepModels />);
    expect(modelsHtml).toContain('提供商');
    expect(modelsHtml).toContain('模型');
    expect(modelsHtml).toContain('模式');
    expect(modelsHtml).toContain('自动');

    const computerHtml = renderZh(<StepComputer />);
    expect(computerHtml).toContain('h-full w-full');

    const appsHtml = renderZh(<StepApps />);
    expect(appsHtml).toContain('Acme 续约方案');
    expect(appsHtml).toContain('已签署');
    expect(appsHtml).toContain('等待法务审核');
  });

  test('audit-i18n.mjs protects Home/Navbar/Footer while keeping Enterprise/Pricing/Legal/Contact/Security/Self-Hosted exempted', () => {
    const auditScript = fs.readFileSync(
      path.join(process.cwd(), 'scripts', 'audit-i18n.mjs'),
      'utf8',
    );
    for (const excluded of [
      '/src/app/[locale]/(public)/(marketing)/enterprise/page.tsx',
      '/src/app/[locale]/(public)/(marketing)/pricing/page.tsx',
      '/src/app/[locale]/(public)/(marketing)/contact/page.tsx',
      '/src/app/[locale]/(public)/(marketing)/security/page.tsx',
      '/src/app/[locale]/(public)/(marketing)/self-hosted/page.tsx',
      '/src/app/[locale]/(public)/(seo)/legal/',
    ]) {
      expect(auditScript).toContain(excluded);
    }

    for (const covered of [
      '/src/components/home/footer.tsx',
      '/src/components/home/product-menu.tsx',
      '/src/features/marketing/landing-hero/sand-band-hero.tsx',
      '/src/features/marketing/landing-sections/how-it-works-tabs.tsx',
      '/src/features/marketing/landing-sections/trust-band.tsx',
      '/src/features/marketing/landing-sections/faq-section.tsx',
      '/src/features/marketing/landing-sections/works-with-strip.tsx',
    ]) {
      expect(auditScript).not.toContain(covered);
    }
  });
});
