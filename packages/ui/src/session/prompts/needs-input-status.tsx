'use client';

import { useTranslations } from '../../i18n';
import { SessionDotMatrix } from '../../primitives/dot-matrix/session-dot-matrix';
import { StatusBadge } from '../../primitives/status';

/**
 * The status line above a card the run waits on: an agent's question, a
 * permission, a colleague's access. It says the run stopped for the person,
 * so the card reads as a request and not as one more message. The glyph is
 * the session's dot matrix, drawn in the badge's own warning hue
 * (`currentColor`).
 */
export function NeedsInputStatus() {
  const t = useTranslations('questionPrompt');
  return (
    <StatusBadge tone="warning" role="status" className="mb-2">
      <span aria-hidden="true" className="text-kortix-orange inline-flex shrink-0">
        <SessionDotMatrix size={12} />
      </span>
      {t('needsInput')}
    </StatusBadge>
  );
}

/**
 * The fill of the one primary action on a card the run waits on: the
 * question's Next / Submit, the colleague access Allow, the permission
 * Allow once. The brand accent (`kortix-base`), the same on all three. The
 * Button keeps its own press scale. White is the label on the brand blue in
 * both themes; no semantic ink token stays white in dark.
 */
export const NEEDS_INPUT_PRIMARY_BUTTON = 'bg-kortix-base hover:bg-kortix-base text-white hover:opacity-90';
