'use client';

import { DiffView } from '../../../diff/diff-view';
export {
  patchFilesFromCall,
  patchFilesFromText,
  type PatchFileLite,
} from './patch-files';

export const PATCH_TYPE_STYLE: Record<
  string,
  { label: string; tone: 'success' | 'warning' | 'destructive' | 'info' }
> = {
  add: { label: 'Add', tone: 'success' },
  update: { label: 'Edit', tone: 'warning' },
  delete: { label: 'Delete', tone: 'destructive' },
  move: { label: 'Move', tone: 'info' },
};

export function RawPatchDiffView({ patch }: { patch: string; filename: string }) {
  if (!patch) return null;
  return <DiffView patch={patch} layout="unified" hideFileHeader />;
}
