'use client';

import { getProjectSession, getSandboxUrlForExternalId, readBlob, readFile } from '@kortix/sdk';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';

import { type FileOwner, fileOwnerScope } from '../../internal/stores/file-preview-store';
import type { FileSource } from '../viewer/file-source';
import { keepBlobIfUnchanged } from './hooks/blob-identity';

/** The query key prefix of every read of `owner`'s files, text and bytes. */
export function sessionFilesKey({ projectId, sessionId }: FileOwner): readonly unknown[] {
  return ['session-file', projectId, sessionId];
}

/** The query key of `owner`'s bytes at `path`. */
export function sessionBlobKey(owner: FileOwner, path: string | null): readonly unknown[] {
  return [...sessionFilesKey(owner), 'blob', path];
}

/** No owner: `useSessionFileSource` still runs (hooks run every render) but a null path never reads. */
export const NO_OWNER: FileOwner = { projectId: '', sessionId: '' };

/** Read-only live bytes from an explicit session. Never starts or adopts its runtime. */
export function useSessionFileSource(owner: FileOwner): FileSource {
  const { projectId, sessionId } = owner;
  return useMemo(() => {
    async function runtimeUrl() {
      const row = await getProjectSession(projectId, sessionId, { showErrors: false });
      if (!row.sandbox_url) throw new Error('This session has no available computer.');
      const externalId = row.sandbox_url.match(/\/p\/([^/]+)\//)?.[1];
      if (!externalId) throw new Error('This session has no available computer.');
      return getSandboxUrlForExternalId(externalId);
    }
    const scope = fileOwnerScope({ projectId, sessionId });
    const source: FileSource = {
      id: scope,
      captionScope: scope,
      bytesOnly: true,
      editablePreview: false,
      useFileContent: (path) => useQuery({
        queryKey: [...sessionFilesKey({ projectId, sessionId }), 'text', path],
        queryFn: async () => {
          if (!path) throw new Error('No file selected.');
          return readFile(path, await runtimeUrl());
        },
        enabled: !!path,
        retry: false,
      }),
      useBinaryBlob: (path) => {
        const queryClient = useQueryClient();
        const queryKey = sessionBlobKey({ projectId, sessionId }, path);
        const query = useQuery({
          queryKey,
          queryFn: async () => {
            if (!path) throw new Error('No file selected.');
            // Same bytes keep the same Blob, so a refetch redraws nothing and a
            // digest check of these bytes runs once.
            return keepBlobIfUnchanged(queryClient.getQueryData<Blob>(queryKey), await readBlob(path, await runtimeUrl()));
          },
          enabled: !!path,
          retry: false,
        });
        const [blobUrl, setBlobUrl] = useState<string | null>(null);
        useEffect(() => {
          if (!query.data) { setBlobUrl(null); return; }
          const url = URL.createObjectURL(query.data);
          setBlobUrl(url);
          return () => URL.revokeObjectURL(url);
        }, [query.data]);
        return { blobUrl, blob: query.data ?? null, isLoading: query.isLoading, error: query.error?.message ?? null };
      },
      download: async (path, name) => {
        const url = URL.createObjectURL(await readBlob(path, await runtimeUrl()));
        const link = document.createElement('a');
        link.href = url;
        link.download = name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 0);
      },
      upload: async () => { throw new Error('Embedded session previews are read-only.'); },
    };
    return source;
  }, [projectId, sessionId]);
}
