import { FeatureSplit } from '@/features/marketing/kit/feature-split';
import { MarketingButton } from '@/features/marketing/kit/marketing-button';
import { useTranslations } from '@/i18n/use-translations';
import Link from 'next/link';

export function FrameworkBand() {
  const tMarketing = useTranslations('hardcodedUi.i18nComplete');
  const t = useTranslations('homeLanding.framework');

  return (
    <FeatureSplit
      id="framework"
      title={tMarketing('texte09094c1111d')}
      titleMuted={t('titleMuted')}
      body={[t('body0'), t('body1')]}
      cells={[
        { k: 'kortix.yaml', v: t('cellYaml') },
        { k: 'pi coding agent', v: t('cellPi') },
        { k: '@kortix/sdk', v: t('cellSdk') },
        { k: '@kortix/ui', v: t('cellUi') },
      ]}
      cols="lg:grid-cols-4"
      after={
        <div className="mt-8 px-8 lg:px-28">
          <MarketingButton variant="secondary" size="md" className="hit-area-y-1" asChild>
            <Link href="/framework">{tMarketing('text95b74a4f4d4b')}</Link>
          </MarketingButton>
        </div>
      }
    />
  );
}
