/**
 * useFilePreviewData — loads what `FilePreview` needs for one sandbox file.
 * Shared by `FileViewer` (full screen) and the session's file preview sheet, so
 * the load rules live in one place:
 *
 * - text types load as text, image / PDF / DOCX load as a blob; spreadsheets
 *   and archives show a download prompt, so their bytes are never loaded
 * - an image, and a PDF on iOS, stream to a cache file instead
 *   (`previewReadsFromFile`): the renderer reads `file://` and the bytes never
 *   enter JS. A failed download falls back to the blob read (an older
 *   daemon). The cache file is deleted when the preview closes.
 * - a file over the preview limits (`previewDecision`) is not fetched, and a
 *   fetched blob over the limit is never converted: the data URL is a second,
 *   larger copy in JS
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';

import type { SandboxFile } from '@/api/types';
import { blobToDataURL, downloadSandboxFileForPreview, useSandboxFileBlob, useSandboxFileContent } from '@/lib/files/hooks';
import { log } from '@/lib/logger';
import { type SharedImageSource, useSharedImage } from '@/lib/files/shared-image';
import { previewDecision } from '@/lib/files/preview-limits';
import {
  FilePreviewType,
  getFilePreviewType,
  previewFetchKind,
  previewReadsFromFile,
} from '@/lib/files/preview-type';

interface FilePreviewDataOptions {
  /**
   * `false`: nothing is fetched. The session's file preview sheet passes it for
   * a file it does not render (a PDF, an Office file, an archive, media).
   */
  enabled?: boolean;
}

export function useFilePreviewData(
  file: SandboxFile | null,
  sandboxUrl: string | undefined,
  { enabled = true }: FilePreviewDataOptions = {}
) {
  const { t } = useTranslation();
  const [blobUrl, setBlobUrl] = useState<string | undefined>();

  const previewType = file ? getFilePreviewType(file.name) : FilePreviewType.OTHER;
  // Blobs render from a data URL, text renders as text, and the rest (spread-
  // sheets, archives) download instead of loading.
  const kind = previewFetchKind(previewType);
  const isBinaryFile = kind !== 'text';
  // Size from the directory listing, when it reports one.
  const listingDecision = file ? previewDecision({ size: file.size, previewType }) : 'preview';
  // An image the card (or a `show`) already loaded draws from the app's shared
  // image store: its native source, no blob read and no data URL (R38). A
  // failed draw (an expired token) falls back to the blob read.
  const shared = useSharedImage(sandboxUrl, enabled && previewType === FilePreviewType.IMAGE ? file?.path : null);
  // Per file: one failed draw sends only that file to the blob read.
  const [failedPath, setFailedPath] = useState<string | null>(null);
  const sharedFailed = !!file && failedPath === file.path;
  const imageSource: SharedImageSource | undefined = shared && !sharedFailed ? shared.source : undefined;
  const rendersBlob = kind === 'blob' && !imageSource;
  const shouldFetchText = enabled && !!file && !isBinaryFile && listingDecision !== 'too-large';
  // A failed cache download for this path sends it to the blob read.
  const [fileFailedPath, setFileFailedPath] = useState<string | null>(null);
  const [fileAttempt, setFileAttempt] = useState(0);
  const shouldDownloadFile =
    enabled &&
    !!file &&
    !!sandboxUrl &&
    rendersBlob &&
    listingDecision !== 'too-large' &&
    previewReadsFromFile(previewType, Platform.OS) &&
    fileFailedPath !== file.path;
  const shouldFetchBlob = enabled && !!file && rendersBlob && listingDecision !== 'too-large' && !shouldDownloadFile;
  const [cached, setCached] = useState<{ path: string; uri: string; size: number | undefined } | null>(null);
  const downloadPath = shouldDownloadFile ? file?.path : undefined;

  useEffect(() => {
    if (!downloadPath || !sandboxUrl) {
      setCached(null);
      return;
    }
    let cancelled = false;
    let uri: string | null = null;
    setCached(null);
    downloadSandboxFileForPreview(sandboxUrl, downloadPath).then(
      (result) => {
        uri = result.uri;
        if (cancelled) {
          FileSystem.deleteAsync(result.uri, { idempotent: true }).catch(() => {});
          return;
        }
        setCached({ path: downloadPath, ...result });
      },
      (error) => {
        if (cancelled) return;
        log.warn('[FilePreview] cache download failed, reading the blob instead:', error);
        setFileFailedPath(downloadPath);
      },
    );
    return () => {
      cancelled = true;
      if (uri) FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
    };
  }, [downloadPath, sandboxUrl, fileAttempt]);
  const cachedFile = cached && cached.path === downloadPath ? cached : null;
  const cachedTooLarge = !!cachedFile && previewDecision({ size: cachedFile.size, previewType }) === 'too-large';

  const {
    data: textContent,
    isLoading: isLoadingText,
    error: textError,
    refetch: refetchText,
  } = useSandboxFileContent(
    shouldFetchText ? sandboxUrl : undefined,
    shouldFetchText ? file?.path : undefined
  );

  const {
    data: blob,
    isLoading: isLoadingBlob,
    error: blobError,
    refetch: refetchBlob,
  } = useSandboxFileBlob(
    shouldFetchBlob ? sandboxUrl : undefined,
    shouldFetchBlob ? file?.path : undefined
  );

  // The listing may not report a size; the fetched blob always does.
  const blobTooLarge = !!blob && previewDecision({ size: blob.size, previewType }) === 'too-large';

  // A conversion that fails shows the preview's error state, not a loader.
  const [convertError, setConvertError] = useState<Error | null>(null);
  useEffect(() => {
    let cancelled = false;
    setConvertError(null);
    if (blob && file?.path && !blobTooLarge) {
      blobToDataURL(blob, file.path).then(
        (url) => {
          if (!cancelled) setBlobUrl(url);
        },
        (error: unknown) => {
          if (cancelled) return;
          log.error('[FilePreview] blob conversion failed:', error);
          setBlobUrl(undefined);
          setConvertError(error instanceof Error ? error : new Error(t('files.couldNotRead', 'The file could not be read.')));
        },
      );
    } else {
      setBlobUrl(undefined);
    }
    return () => {
      cancelled = true;
    };
  }, [blob, file?.path, blobTooLarge, t]);

  const readError = blobError || convertError;

  return {
    previewType,
    isBinaryFile,
    shouldFetchText,
    textContent,
    textError,
    blob,
    blobError: readError,
    blobTooLarge: blobTooLarge || cachedTooLarge,
    /** A `data:` URL from the blob read, or the cache file's `file://` URI. */
    blobUrl: cachedFile ? (cachedTooLarge ? undefined : cachedFile.uri) : blobUrl,
    /** The shared store's source for an image already loaded elsewhere, and its ratio. */
    imageSource,
    imageRatio: imageSource ? (shared?.ratio ?? null) : null,
    /** Called when `imageSource` fails to draw: read the file instead. */
    dropImageSource: () => setFailedPath(file?.path ?? null),
    isLoading: isLoadingText || isLoadingBlob || (shouldDownloadFile && !cachedFile),
    /** Loads again after a failure (a sandbox that was asleep). */
    retry: () => {
      if (shouldFetchText) void refetchText();
      if (shouldFetchBlob) void refetchBlob();
      if (shouldDownloadFile) setFileAttempt((n) => n + 1);
    },
    error: textError || readError,
    /** The size `FilePreview` checks against the preview limits. */
    size: cachedFile?.size ?? blob?.size ?? file?.size,
  };
}
