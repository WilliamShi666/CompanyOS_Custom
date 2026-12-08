'use client';

import { Button } from '@kortix/ui/button';
import { ArtifactFileView, ArtifactFrame, SLIDE_STAGE, artifactDownloads, downloadArtifactFile } from '@kortix/ui/artifacts';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@kortix/ui/dropdown-menu';
import Hint from '@kortix/ui/hint';
import { DownloadSimpleIcon } from '@phosphor-icons/react';

import { DOWNLOAD_FORMAT_ICON } from '@/features/artifacts/download-format';
import { useTranslations } from '@/i18n/use-translations';

/** A public file artifact (a deck, a sheet, a PDF): the Files viewer over its public content URL. */
export function PublicArtifactFile({ contentUrl, entry }: { contentUrl: string; entry: string }) {
  return (
    <div className="absolute inset-0">
      <ArtifactFileView viewUrl={contentUrl} entry={entry} />
    </div>
  );
}

/** A public HTML deck: laid out at 1920 × 1080 and scaled to fit, as in the app. */
export function PublicArtifactDeck({ contentUrl, title, frameKey }: { contentUrl: string; title: string; frameKey: string }) {
  return <ArtifactFrame frameKey={frameKey} src={contentUrl} title={title} className="absolute inset-0" stage={SLIDE_STAGE} referrerPolicy="no-referrer" />;
}

/**
 * The share bar's Download: each document as it is, in one click. A deck with
 * a PDF copy offers both, as the app's viewer does. A page bundle offers none:
 * its index.html alone opens broken.
 */
export function PublicArtifactDownload({
  contentUrl,
  entry,
  files,
}: {
  contentUrl: string;
  entry: string;
  /** The artifact's top-level file names; older servers send none. */
  files?: string[];
}) {
  const t = useTranslations('artifacts');
  const downloads = artifactDownloads({ entry, files: (files ?? [entry]).map((path) => ({ path })) });
  const button = (onClick?: () => void) => (
    <Button size="sm" variant="secondary" onClick={onClick}>
      <DownloadSimpleIcon className="size-3.5" aria-hidden /> {t('download')}
    </Button>
  );
  const [only] = downloads;
  if (!only) return null;
  if (downloads.length === 1) {
    return (
      <Hint label={t(`downloadAs.${only.format}`)} side="bottom">
        {button(() => downloadArtifactFile(contentUrl, only.path))}
      </Hint>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{button()}</DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {downloads.map((download) => {
          const Glyph = DOWNLOAD_FORMAT_ICON[download.format];
          return (
            <DropdownMenuItem key={download.path} onSelect={() => downloadArtifactFile(contentUrl, download.path)}>
              <Glyph /> {t(`downloadAs.${download.format}`)}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
