'use client';

import { SunDimIcon } from '@phosphor-icons/react';
import { useParams } from 'next/navigation';

import { useTranslations } from '@/i18n/use-translations';
import { EmptyArt } from '@kortix/ui/empty-art';
import { EmptyState } from '@kortix/ui/empty-state';
import { CompanyMemoryPage, useWorkspaceMemory } from '@kortix/ui/workspace';

/**
 * /workspaces/[id]/memory — the Workspace memory: what every agent in the
 * project knows. Only `config_volume` serves its layer (`company`). Without
 * it the page says so and loads nothing, whatever `chat` is: channels do not
 * bring this layer back, so the page offers no flag to turn on.
 */
export default function ProjectMemoryPage() {
  const { id } = useParams<{ id: string }>();
  const t = useTranslations('spaces.memory.company');
  const { page } = useWorkspaceMemory(id);

  if (page === 'loading') return null;
  if (page === 'unavailable') {
    return (
      <EmptyState
        className="min-h-full"
        media={<EmptyArt icon={SunDimIcon} />}
        title={t('title')}
        description={t('unavailable')}
      />
    );
  }
  return <CompanyMemoryPage projectId={id} />;
}
