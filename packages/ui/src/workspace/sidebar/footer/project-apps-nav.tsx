'use client';

import { uiRoutes } from '../../../lib/routes';
import { ProjectNavRow } from '../../../internal/layout/project-nav-row';

import { useTranslations } from '../../../i18n';
import { PROJECT_ACTIONS } from '../../../internal/lib/project-actions';
import { useProjectCan } from '../../../internal/lib/use-project-can';
import { useFeatureFlag, useProjectApps } from '@kortix/sdk/react';
import { BooksIcon, CardsThreeIcon, GlobeSimpleIcon } from '@phosphor-icons/react';
import { useUiPathname } from '../../../providers/ui-provider';
import { railPanelPageOf } from '../rail-page-panel';

/**
 * The Apps row is the project's library: its Apps and its artifacts
 * (KRTX-5370; the page has a tab per type). It shows to a caller who can
 * deploy an App, while the project has an App they can open, and wherever the
 * project has Artifacts (the `artifacts` flag, where the Artifacts row used to
 * show). A member who can do none of these got an empty page that told them
 * to "ask an agent to build one". Nothing shows until the answers land, so
 * the row never appears and then vanishes.
 */
export function useAppsRowVisible(projectId: string | undefined): boolean {
  const canDeploy = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_APP_DEPLOY);
  const apps = useProjectApps(projectId);
  const artifactsOn = useFeatureFlag(projectId, 'artifacts').enabled;
  if (canDeploy.allowed === true || artifactsOn) return true;
  if (canDeploy.isLoading) return false;
  return (apps.data?.length ?? 0) > 0;
}

/**
 * The `library` flag (work in progress): on, one Library row and one page for
 * Apps and artifacts. Off, the sidebar has an Apps row and an Artifacts row,
 * each to its own page.
 */
export function useLibraryEnabled(projectId: string | undefined): boolean {
  return useFeatureFlag(projectId, 'library').enabled === true;
}

/** `pathname` is `href` or a page under it. */
function under(pathname: string | null, href: string): boolean {
  return !!pathname && (pathname === href || pathname.startsWith(`${href}/`));
}

/**
 * The Apps row. With `library` on it is the Library: Apps and artifacts, one
 * page. Off, it is Apps only, and `ProjectArtifactsNavItem` sits under it.
 */
export function ProjectAppsNavItem({ projectId }: { projectId: string }) {
  const library = useLibraryEnabled(projectId);
  return library ? <LibraryNavRow projectId={projectId} /> : <AppsOnlyNavRow projectId={projectId} />;
}

/** `library` off: the Apps row, to `/apps`, which lists the project's Apps. */
function AppsOnlyNavRow({ projectId }: { projectId: string }) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const pathname = useUiPathname();
  const canDeploy = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_APP_DEPLOY);
  const apps = useProjectApps(projectId);
  const href = projectId ? uiRoutes().apps(projectId) : null;
  const visible = canDeploy.allowed === true || (!canDeploy.isLoading && (apps.data?.length ?? 0) > 0);
  if (!href || !visible) return null;
  const label = tI18nComplete.raw('text89dd748442c1');
  return (
    <ProjectNavRow active={under(pathname, href)} label={label} href={href} prefetch>
      <span className="shrink-0">
        <GlobeSimpleIcon />
      </span>
      {label}
    </ProjectNavRow>
  );
}

/** `library` off: the Artifacts row, to `/artifacts`, where the project has Artifacts. */
export function ProjectArtifactsNavItem({ projectId }: { projectId: string }) {
  const t = useTranslations('artifacts');
  const pathname = useUiPathname();
  const library = useLibraryEnabled(projectId);
  const artifactsOn = useFeatureFlag(projectId, 'artifacts').enabled === true;
  const href = projectId ? uiRoutes().artifacts(projectId) : null;
  if (!href || library || !artifactsOn) return null;
  const label = t('title');
  return (
    <ProjectNavRow active={under(pathname, href)} label={label} href={href} prefetch>
      <span className="shrink-0">
        <CardsThreeIcon />
      </span>
      {label}
    </ProjectNavRow>
  );
}

/** `library` on: one row for the project's library of Apps and artifacts. No hover card; the page lists them. */
function LibraryNavRow({ projectId }: { projectId: string }) {
  const tLibrary = useTranslations('appsList');
  const pathname = useUiPathname();
  const visible = useAppsRowVisible(projectId);
  const href = projectId ? uiRoutes().apps(projectId) : null;
  if (!href || !visible) return null;
  const label = tLibrary('library');
  return (
    <ProjectNavRow
      active={railPanelPageOf(projectId, pathname) === 'apps'}
      label={label}
      href={href}
      prefetch
    >
      {/* shrink-0 so the glyph keeps its box when the label is long or the
              sidebar is narrow — the sibling rows wrap their icons the same way. */}
      <span className="shrink-0">
        {/* regular, lighter than the app-wide bold: the Library glyph reads too heavy at bold. */}
        <BooksIcon weight="regular" />
      </span>
      {label}
    </ProjectNavRow>
  );
}
