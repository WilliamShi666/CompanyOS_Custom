'use client';

import {
  AGENT_SETUP_EVENTS,
  agentSetupEventProperties,
  guideUrl,
  setupPromptFor,
  type AgentSetupSource,
} from '@kortix/shared/setup-guide';
import { Button } from '@kortix/ui/button';
import { Copy } from '@kortix/ui/icons';
import { Claude } from '@kortix/ui/internal/icons/claude';
import { Codex } from '@kortix/ui/internal/icons/codex';
import { SolidCheckIcon } from '@kortix/ui/internal/icons/solid-check-icon';
import {
  Modal,
  ModalBody,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
} from '@kortix/ui/modal';
import { ArrowRightIcon } from '@phosphor-icons/react';
import { useState } from 'react';

import { useCopy, useSetupTarget } from '@/features/marketing/one-prompt/copy-hooks';
import { track } from '@/lib/track';

/** A coding agent named in running text, with its mark (founder call 2026-11-10: Claude and Codex show their logos). */
function Agent({ name }: { name: 'Claude Code' | 'Codex' }) {
  const Icon = name === 'Codex' ? Codex : Claude;
  return (
    <span className="text-foreground inline-flex items-center gap-1 font-medium whitespace-nowrap">
      <span aria-hidden className="inline-flex shrink-0">
        <Icon className="size-[1em]" />
      </span>
      {name}
    </span>
  );
}

/**
 * The second way in on the homepage (KRTX-5433), beside the sign-up button:
 * "Set up with your coding agent" opens the general-purpose setup prompt, a
 * button that copies it, and where to paste it. The prompt is
 * `setupPromptFor` for the deployment that serves the page, the same text the
 * docs quickstart renders (`blume-components/SetupPrompt.astro`).
 *
 * Analytics (`AGENT_SETUP_EVENTS`): one `agent_setup_cta_clicked` per click
 * that opens the dialog, and one `agent_setup_prompt_copied` per clipboard
 * write that succeeded. Neither carries the prompt or anything the visitor
 * typed.
 */
export function AgentSetupCta({ source }: { source: AgentSetupSource }) {
  const [open, setOpen] = useState(false);
  const target = useSetupTarget();
  const prompt = setupPromptFor(target);
  const guide = guideUrl(target);
  const { copied, copy } = useCopy(prompt);

  const openDialog = () => {
    track(AGENT_SETUP_EVENTS.ctaClicked, agentSetupEventProperties(source, window.location.pathname));
    setOpen(true);
  };

  const copyPrompt = async () => {
    // A refused write (no permission, an insecure origin) copies nothing and reports nothing.
    if (!(await copy())) return;
    track(AGENT_SETUP_EVENTS.promptCopied, agentSetupEventProperties(source, window.location.pathname));
  };

  return (
    <>
      <button
        type="button"
        onClick={openDialog}
        className="text-muted-foreground hover:text-foreground hit-area-y-4 inline-flex items-center gap-1.5 text-sm font-medium transition-colors"
      >
        Set up with your coding agent
        <ArrowRightIcon aria-hidden className="size-3.5" />
      </button>
      <Modal open={open} onOpenChange={setOpen}>
        <ModalContent className="lg:max-w-2xl">
          <ModalHeader>
            <ModalTitle>Set up with your coding agent</ModalTitle>
            <ModalDescription>
              Your coding agent sets up a Kortix workspace for your project, with you.
            </ModalDescription>
          </ModalHeader>
          <ModalBody>
            <pre className="bg-muted text-foreground rounded-md p-3 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap">
              {prompt}
            </pre>
            <ol className="text-muted-foreground list-decimal space-y-1.5 pl-5 text-sm marker:tabular-nums">
              <li>
                Open <Agent name="Claude Code" /> or <Agent name="Codex" /> in your project&apos;s
                folder, on your computer.
              </li>
              <li>
                Paste the prompt. Your agent reads the guide, looks at the project and asks its
                questions in one message.
              </li>
              <li>
                Approve each sign-in in your browser when it asks. It waits for you there and never
                signs in for you.
              </li>
            </ol>
            <p className="text-muted-foreground text-sm">
              The guide your agent follows:{' '}
              <a
                href={guide}
                target="_blank"
                rel="noopener noreferrer"
                className="text-foreground underline underline-offset-2"
              >
                {guide.replace(/^https?:\/\//, '')}
              </a>
            </p>
          </ModalBody>
          <ModalFooter>
            <Button type="button" onClick={() => void copyPrompt()}>
              {copied ? <SolidCheckIcon /> : <Copy />}
              Copy prompt
            </Button>
            <span aria-live="polite" className="sr-only">
              {copied ? 'Prompt copied' : ''}
            </span>
          </ModalFooter>
        </ModalContent>
      </Modal>
    </>
  );
}
