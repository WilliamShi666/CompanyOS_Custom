/**
 * RevertChangeRequestDialog — confirms Revert on one merged change request.
 *
 * Revert adds one commit to the base branch that takes back what the merge
 * brought in; later commits stay. A refused revert (409: not merged, already
 * reverted, a conflict with later commits, a secret; 403: no merge permission)
 * keeps the dialog open with the server's message in place of the question.
 * A success closes it with a toast; the hook refetches the session's change
 * requests, so the row then reads "Reverted in commit …".
 */
import * as React from 'react';
import { useTranslation } from 'react-i18next';
import type { ChangeRequest } from '@kortix/sdk';

import { PendingConfirmDialog } from '@/components/kortix/pending-confirm-dialog';
import { useToast } from '@/components/kortix/toast-provider';
import { useRevertChangeRequest } from '@/lib/projects/hooks';

interface RevertChangeRequestDialogProps {
  projectId: string;
  /** The request to revert; null keeps the dialog closed. */
  cr: ChangeRequest | null;
  onClose: () => void;
}

export function RevertChangeRequestDialog({ projectId, cr, onClose }: RevertChangeRequestDialogProps) {
  const { t } = useTranslation();
  const toast = useToast();
  const revert = useRevertChangeRequest(projectId);
  const [error, setError] = React.useState<string | null>(null);

  // A new request starts without the last one's refusal.
  React.useEffect(() => setError(null), [cr?.cr_id]);

  const onConfirm = () => {
    if (!cr) return;
    setError(null);
    revert.mutate(cr.cr_id, {
      onSuccess: () => {
        toast.success(
          t('session.revertCr.revertedToast', {
            number: cr.number,
            defaultValue: 'Change request #{{number}} reverted',
          }),
        );
        onClose();
      },
      onError: (err: Error) =>
        setError(err.message || t('session.revertCr.failed', 'Could not revert the change request.')),
    });
  };

  return (
    <PendingConfirmDialog
      open={!!cr}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      pending={revert.isPending}
      title={
        cr
          ? t('session.revertCr.title', {
              number: cr.number,
              defaultValue: 'Revert change request #{{number}}?',
            })
          : ''
      }
      description={
        error ??
        (cr
          ? t('session.revertCr.description', {
              baseRef: cr.base_ref,
              defaultValue: 'A new commit on {{baseRef}} takes back what this change request merged. Later commits stay.',
            })
          : '')
      }
      descriptionError={!!error}
      confirmLabel={
        revert.isPending
          ? t('session.revertCr.reverting', 'Reverting…')
          : t('session.revertCr.revert', 'Revert')
      }
      onConfirm={onConfirm}
    />
  );
}
