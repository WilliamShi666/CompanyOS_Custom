'use client';

import { useFeatureFlag } from '@kortix/sdk/react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { useEffect } from 'react';

import { ArtifactsView } from '@/features/apps/apps-view';

/**
 * /workspaces/[id]/artifacts. With the `library` flag on, the Library at `/apps` lists Apps and
 * artifacts together: an old link (with `?folder=`) lands on the same view there. Off, this is the
 * Artifacts page, with its folders (the layout gates the `artifacts` flag).
 */
export default function ProjectArtifactsPage() {
  const { id } = useParams<{ id: string }>();
  const searchParams = useSearchParams();
  const router = useRouter();
  const library = useFeatureFlag(id, 'library');
  const query = searchParams.toString();
  useEffect(() => {
    if (library.enabled === true) router.replace(`/workspaces/${id}/apps${query ? `?${query}` : ''}`);
  }, [id, library.enabled, query, router]);
  if (library.isLoading || library.enabled === true) return null;
  return <ArtifactsView projectId={id} />;
}
