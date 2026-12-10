'use client';

import { useTranslations } from '@/i18n/use-translations';
import { cn } from '@kortix/ui';
import { Button } from '@kortix/ui/button';
import { CountBadge } from '@kortix/ui/count-badge';
import Hint from '@kortix/ui/hint';
import { ProgressRing } from '@kortix/ui/progress-ring';
import { SidebarToggle } from '@kortix/ui/workspace';
import {
  ArrowUpIcon,
  CaretDownIcon,
  CaretUpDownIcon,
  DotsThreeIcon,
  FolderSimpleIcon,
  GaugeIcon,
  GlobeSimpleIcon,
  MagnifyingGlassIcon,
  NavigationArrowIcon,
  PaperclipIcon,
  ShareIcon,
  SquaresFourIcon,
  TerminalIcon,
} from '@phosphor-icons/react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { CustomizeGlyph } from './customize-glyph';

import { SessionStatusMark } from './session-status-mark';

/**
 * The Kortix session screen, rebuilt as live DOM for the landing hero (Paper
 * "Kortix 2", HVL-0). It is drawn once at the board's size, 1264 × 860, and
 * scaled to the column, so it reads as the product at
 * every width instead of reflowing into something the product never shows.
 *
 * Every name and number is a synthetic "Arcadia" fixture. The script plays
 * when `play` turns true (or, without `play`, when it scrolls into view): the
 * prompt is typed and sent, the turn works, then the reply lands block by
 * block and rests on the exact board state. Reduced motion skips straight to
 * that state.
 */

export const W = 1264;
export const H = 860;

const PROMPT_LENGTH = 85;

const TODAY_ITEMS = [
  { id: 'Monday revenue report', key: 'todayMondayRevenue' },
  { id: 'Triage support tickets', key: 'todayTriageTickets' },
  { id: 'Review change request', key: 'todayReviewCr' },
  { id: 'Q4 board deck', key: 'todayQ4Deck' },
] as const;

// Mostly live work, in the sidebar's own glyphs (session-status-mark.tsx):
//   running      the agent is working: green arc with a fading trail
//   done         the agent is idle, ready for a prompt: green dot ring
//   needs-you    waiting on you: blue question (answer) or diff (review)
//   stopped      asleep: gray ring
type RowStatus =
  | { status: 'running' | 'done' | 'stopped' }
  | { status: 'needs-you'; waitingOn: 'answer' | 'review' };
const STATUS: Record<string, RowStatus> = {
  'Quiet deals follow-up': { status: 'running' },
  'Monday revenue report': { status: 'running' },
  'Triage support tickets': { status: 'running' },
  'Review change request': { status: 'needs-you', waitingOn: 'review' },
  'Q4 board deck': { status: 'done' },
  'Renewal emails': { status: 'needs-you', waitingOn: 'answer' },
  'Onboard a new hire': { status: 'running' },
  'Weekly pipeline summary': { status: 'done' },
  'Clean up the vendor list': { status: 'stopped' },
  'Fix the onboarding docs': { status: 'running' },
};

function RowStatusMark({ row }: { row: RowStatus }) {
  return (
    <span className="flex size-4 shrink-0 items-center justify-center">
      <SessionStatusMark {...row} />
    </span>
  );
}
const THIS_WEEK_ITEMS = [
  { id: 'Renewal emails', key: 'weekRenewalEmails' },
  { id: 'Onboard a new hire', key: 'weekOnboardHire' },
  { id: 'Weekly pipeline summary', key: 'weekPipelineSummary' },
  { id: 'Clean up the vendor list', key: 'weekCleanVendorList' },
  { id: 'Fix the onboarding docs', key: 'weekFixOnboardingDocs' },
] as const;

const STATS_KEYS = [
  { key: 'statRevenue', value: '$4.82M' },
  { key: 'statNewAccounts', value: '186' },
  { key: 'statChurned', value: '12' },
  { key: 'statRenewalRate', value: '92.4%' },
] as const;

const WORK_STEP_KEYS = ['step1', 'step2', 'step3'] as const;

/** Seconds the turn "works" for, shown as 4m 12s. */
const WORKED_SECONDS = 252;

/** Script beats, in ms from the moment the window is in view. */
const BEAT = {
  typeStart: 500,
  charMs: 16,
  sendGap: 350,
  workMs: 1400,
  blockGap: 110,
} as const;

/** Reply blocks after the "Worked for" row, in reading order. */
const BLOCKS = 7;

type Stage = { typed: number; sent: boolean; worked: number; done: boolean; shown: number };

const FINAL: Stage = {
  typed: 0,
  sent: true,
  worked: WORKED_SECONDS,
  done: true,
  shown: BLOCKS,
};
const START: Stage = { typed: 0, sent: false, worked: 0, done: false, shown: 0 };

function formatWorked(s: number) {
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
}

function useScript(target: React.RefObject<HTMLElement | null>, play: boolean | undefined) {
  const [stage, setStage] = useState<Stage>(START);

  useEffect(() => {
    const el = target.current;
    if (!el || play === false) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setStage(FINAL);
      return;
    }

    const timers: number[] = [];
    let raf = 0;
    const at = (ms: number, fn: () => void) => timers.push(window.setTimeout(fn, ms));

    const run = () => {
      for (let i = 1; i <= PROMPT_LENGTH; i++) {
        at(BEAT.typeStart + i * BEAT.charMs, () => setStage((s) => ({ ...s, typed: i })));
      }
      const sendAt = BEAT.typeStart + PROMPT_LENGTH * BEAT.charMs + BEAT.sendGap;
      at(sendAt, () => {
        setStage((s) => ({ ...s, typed: 0, sent: true }));
        // The counter is time passing, so it runs linear against the clock.
        const t0 = performance.now();
        const tick = (now: number) => {
          const p = Math.min(1, (now - t0) / BEAT.workMs);
          setStage((s) => ({ ...s, worked: Math.round(p * WORKED_SECONDS) }));
          if (p < 1) raf = requestAnimationFrame(tick);
        };
        raf = requestAnimationFrame(tick);
      });
      const doneAt = sendAt + BEAT.workMs + 120;
      at(doneAt, () => setStage((s) => ({ ...s, done: true })));
      for (let b = 1; b <= BLOCKS; b++) {
        at(doneAt + b * BEAT.blockGap, () => setStage((s) => ({ ...s, shown: b })));
      }
    };

    // A host that says when to play owns the timing; on its own the window
    // plays the first time it is a third in view.
    const io = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        io.disconnect();
        run();
      },
      { threshold: 0.35 },
    );
    if (play) run();
    else io.observe(el);
    return () => {
      io.disconnect();
      timers.forEach(clearTimeout);
      cancelAnimationFrame(raf);
    };
  }, [target, play]);

  return stage;
}

/** Fits the fixed-size board to its column. */
export function useFitScale(frame: React.RefObject<HTMLElement | null>) {
  const [scale, setScale] = useState(1);
  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      if (entry) setScale(entry.contentRect.width / W);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [frame]);
  return scale;
}

/** One reply block: in the DOM from the first frame, raised when its beat lands. */
function Reveal({
  on,
  children,
  className,
}: {
  on: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'duration-moderate transition-[opacity,translate] ease-out motion-reduce:transition-none',
        on ? 'translate-y-0 opacity-100' : 'translate-y-1 opacity-0',
        className,
      )}
    >
      {children}
    </div>
  );
}

function Icon({ d, size = 16, children }: { d?: string; size?: number; children?: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      aria-hidden
      className="shrink-0"
    >
      {d ? <path d={d} /> : children}
    </svg>
  );
}

function SessionRow({
  id,
  label,
  isCustomSession,
  count,
  active,
  onSelect,
}: {
  id: string;
  label: string;
  isCustomSession?: boolean;
  count?: number;
  active: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-current={active || undefined}
      className={cn(
        'focus-visible:ring-kortix-base flex h-9 w-full shrink-0 items-center justify-between rounded-md px-2 text-left outline-none focus-visible:ring-1',
        active ? 'bg-active' : 'hover:bg-hover',
      )}
    >
      <span className="flex items-center gap-2.5">
        <RowStatusMark row={STATUS[id] ?? (isCustomSession ? { status: 'running' } : { status: 'stopped' })} />
        <span className="text-sm whitespace-nowrap">{label}</span>
      </span>
      {count ? <CountBadge count={count} /> : null}
    </button>
  );
}

function Sidebar({ session }: { session?: string }) {
  const tWin = useTranslations('homeLanding.sessionWindow');
  const today = session
    ? [{ id: session, label: session, isCustomSession: true }, ...TODAY_ITEMS.slice(0, -1).map((item) => ({ id: item.id, label: tWin(item.key), isCustomSession: false }))]
    : TODAY_ITEMS.map((item) => ({ id: item.id, label: tWin(item.key), isCustomSession: false }));
  const [active, setActive] = useState<string>(today[0].id);
  return (
    <aside className="bg-sidebar border-sidebar-border flex w-68 shrink-0 flex-col border-r">
      <div className="flex h-15 shrink-0 items-center justify-between pr-4 pl-4">
        <div className="flex items-center gap-2">
          <span className="bg-foreground text-background flex size-6 items-center justify-center rounded-sm text-xs font-semibold">
            A
          </span>
          <span className="text-sm font-medium">Arcadia</span>
          <CaretUpDownIcon className="text-muted-foreground size-3.5 shrink-0" />
        </div>
        <div className="flex gap-3">
          <MagnifyingGlassIcon className="size-4" />
          <SidebarToggle className="size-4" />
        </div>
      </div>

      <div className="flex flex-col gap-0.5 px-2 pt-1 pb-4">
        <div className="flex h-9 items-center gap-2.5 px-2">
          <NavigationArrowIcon className="size-4 shrink-0 rotate-90" />
          <span className="text-sm">{tWin('newSession')}</span>
        </div>
        <div className="flex h-9 items-center justify-between rounded-md px-2">
          <span className="flex items-center gap-2.5">
            <CustomizeGlyph className="size-4 shrink-0" />
            <span className="text-sm">{tWin('customize')}</span>
          </span>
          <CountBadge count={4} />
        </div>
        <div className="flex h-9 items-center gap-2.5 px-2">
          <FolderSimpleIcon className="size-4 shrink-0" />
          <span className="text-sm">{tWin('drive')}</span>
        </div>
        <div className="flex h-9 items-center gap-2.5 px-2">
          <SquaresFourIcon className="size-4 shrink-0" />
          <span className="text-sm">{tWin('apps')}</span>
        </div>
      </div>

      <div className="text-muted-foreground flex h-8 items-center justify-between px-4 text-sm">
        <span>{tWin('sessions')}</span>
        <DotsThreeIcon aria-hidden className="size-4" />
      </div>
      <nav aria-label={tWin('sessions')} className="flex flex-col px-2">
        <p className="text-muted-foreground h-8 px-2 pt-1.5 text-sm">{tWin('today')}</p>
        {today.map((item) => (
          <SessionRow
            key={item.id}
            id={item.id}
            label={item.label}
            isCustomSession={item.isCustomSession}
            count={item.id === 'Review change request' ? 1 : undefined}
            active={active === item.id}
            onSelect={() => setActive(item.id)}
          />
        ))}
        <p className="text-muted-foreground h-8 px-2 pt-2.5 text-sm">{tWin('thisWeek')}</p>
        {THIS_WEEK_ITEMS.map((item) => (
          <SessionRow
            key={item.id}
            id={item.id}
            label={tWin(item.key)}
            active={active === item.id}
            onSelect={() => setActive(item.id)}
          />
        ))}
      </nav>
    </aside>
  );
}

/**
 * The composer, built from the same parts and classes as the app's
 * ComposerCard: the card (editor + toolbar with the model and effort pickers
 * and the round send button), then the underbar (attach, agent, context ring).
 */
export function Composer({ text }: { text: string }) {
  const tWin = useTranslations('homeLanding.sessionWindow');
  return (
    <div className="bg-background absolute bottom-0 left-1/2 flex w-152 -translate-x-1/2 flex-col pt-4">
      <div className="bg-background border-border relative w-full rounded-xl border pt-3">
        <div className="flex min-w-0 flex-col px-2 pb-2">
          <div className="relative min-w-0 cursor-text px-1 pb-9 text-sm">
            {text ? (
              <p className="text-foreground">
                {text}
                <span
                  aria-hidden
                  className="bg-foreground ml-px inline-block h-4 w-px align-middle"
                />
              </p>
            ) : (
              <p className="text-muted-foreground truncate">
                {tWin('composerPlaceholder')}
              </p>
            )}
          </div>
          <div className="flex items-center justify-between gap-1">
            <div className="flex min-w-0 items-center gap-1">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-muted-foreground rounded-lg"
              >
                <span className="max-w-30 truncate">Sonnet 5.5</span>
                <CaretDownIcon className="size-3" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-muted-foreground gap-1.5 rounded-lg"
              >
                <GaugeIcon className="size-4 shrink-0" />
                <span>{tWin('effortAuto')}</span>
                <CaretDownIcon className="size-3 opacity-50" />
              </Button>
            </div>
            <Button
              type="button"
              size="icon-base"
              aria-label={tWin('sendMessage')}
              disabled={!text}
              className="duration-slow shrink-0 rounded-full p-0 transition-[color,background-color,opacity,scale] ease-out active:scale-[0.96]"
            >
              <ArrowUpIcon className="size-4" />
            </Button>
          </div>
        </div>
      </div>
      <div className="flex items-center justify-between gap-2 px-px pt-1.5 pb-2">
        <div className="flex min-w-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon-base"
            aria-label={tWin('attachFiles')}
            className="text-muted-foreground rounded-lg"
          >
            <PaperclipIcon className="size-4 shrink-0" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="text-muted-foreground rounded-lg"
          >
            <span className="max-w-[100px] truncate">Kortix</span>
            <CaretDownIcon className="size-3" />
          </Button>
        </div>
        <span className="flex size-8 items-center justify-center" aria-hidden>
          <ProgressRing value={18} progressClassName="text-kortix-blue" className="size-4" />
        </span>
      </div>
    </div>
  );
}

function Thread({ stage }: { stage: Stage }) {
  const tWin = useTranslations('homeLanding.sessionWindow');
  const [open, setOpen] = useState(false);
  const shown = (n: number) => stage.shown >= n;

  return (
    <div className="mx-auto flex w-152 flex-col pt-2.5">
      <Reveal
        on={stage.sent}
        className="bg-secondary flex w-122 flex-col gap-2.5 self-end rounded-lg px-4 py-3"
      >
        <p className="text-sm leading-relaxed">{tWin('promptMain')}</p>
        <p className="text-sm leading-relaxed">{tWin('promptMore')}</p>
        <p className="text-muted-foreground text-sm leading-relaxed">{tWin('showMore')}</p>
      </Reveal>

      <div className="flex flex-col gap-4 pt-7">
        <Reveal on={stage.sent}>
          <button
            type="button"
            onClick={() => setOpen((o) => !o)}
            disabled={!stage.done}
            aria-expanded={open}
            className="text-muted-foreground hover:text-foreground focus-visible:ring-kortix-base flex items-center gap-1.5 rounded-sm text-sm outline-none focus-visible:ring-1"
          >
            {stage.done
              ? tWin('workedFor', { time: formatWorked(stage.worked) })
              : tWin('workingFor', { time: formatWorked(stage.worked) })}
            <span
              className={cn('duration-moderate transition-transform ease-out', open && 'rotate-90')}
            >
              <Icon size={10} d="M6 3l5 5-5 5" />
            </span>
          </button>
          {open ? (
            <ul className="text-muted-foreground mt-2 flex flex-col gap-1 border-l pl-3 text-sm">
              {WORK_STEP_KEYS.map((key) => (
                <li key={key}>{tWin(key)}</li>
              ))}
            </ul>
          ) : null}
        </Reveal>

        <Reveal on={shown(1)}>
          <h3 className="text-xl font-semibold tracking-tight">{tWin('dashboardTitle')}</h3>
        </Reveal>
        <Reveal on={shown(2)}>
          <p className="text-sm leading-relaxed">
            {tWin('dashboardDesc')}
          </p>
        </Reveal>
        <Reveal on={shown(3)}>
          <p className="text-sm leading-relaxed">
            {tWin('dashboardCoverage')}
          </p>
        </Reveal>
        <Reveal on={shown(4)} className="pt-2.5">
          <h4 className="text-lg font-semibold tracking-tight">{tWin('section1')}</h4>
        </Reveal>
        <Reveal on={shown(5)}>
          <p className="text-sm leading-relaxed">
            {tWin('section1Body')}
          </p>
        </Reveal>
        <Reveal on={shown(6)}>
          <dl className="border-border flex overflow-hidden rounded-lg border">
            {STATS_KEYS.map((s, i) => (
              <div
                key={s.key}
                className={cn(
                  'flex flex-1 flex-col gap-1 px-4 py-3',
                  i < STATS_KEYS.length - 1 && 'border-border border-r',
                )}
              >
                <dt className="text-muted-foreground text-xs">{tWin(s.key)}</dt>
                <dd className="text-lg tabular-nums">{s.value}</dd>
              </div>
            ))}
          </dl>
        </Reveal>
        <Reveal on={shown(7)} className="pt-2.5">
          <h4 className="text-lg font-semibold tracking-tight">{tWin('section2')}</h4>
        </Reveal>
      </div>
    </div>
  );
}

const DEV_TOOLS = [
  { id: 'terminal', labelKey: 'toolTerminal', Icon: TerminalIcon },
  { id: 'browser', labelKey: 'toolBrowser', Icon: GlobeSimpleIcon },
  { id: 'files', labelKey: 'toolFiles', Icon: FolderSimpleIcon },
] as const;

/**
 * The session header's tools, as in session-site-header.tsx: ghost icon
 * buttons with a tooltip, then Share. Here a click marks the tool open (the
 * window has no panel to show), so the controls answer like the real ones.
 */
export function HeaderTools({ sharing }: { sharing: boolean }) {
  const tWin = useTranslations('homeLanding.sessionWindow');
  const [picked, setOpen] = useState<string | null>(null);
  const open = sharing ? 'share' : picked;
  const toggle = (id: string) => setOpen((current) => (current === id ? null : id));
  return (
    <div className="flex items-center gap-1.5">
      {DEV_TOOLS.map(({ id, labelKey, Icon }) => {
        const label = tWin(labelKey);
        return (
          <Hint key={id} side="bottom" sideOffset={4} label={label}>
            <Button
              variant="ghost"
              size="icon"
              aria-label={label}
              aria-pressed={open === id}
              onClick={() => toggle(id)}
              className="text-foreground aria-pressed:bg-active cursor-pointer transition-colors active:scale-[0.96]"
            >
              <Icon className="size-4" />
            </Button>
          </Hint>
        );
      })}
      <Button
        variant="ghost"
        size="xs"
        aria-pressed={open === 'share'}
        onClick={() => toggle('share')}
        className="aria-pressed:bg-active cursor-pointer rounded-md active:scale-[0.96]"
      >
        <ShareIcon />
        {tWin('share')}
      </Button>
    </div>
  );
}

function Session({ stage }: { stage: Stage }) {
  const tWin = useTranslations('homeLanding.sessionWindow');
  return (
    <section
      aria-label={tWin('sessionAria')}
      className="bg-background relative flex flex-1 flex-col overflow-hidden"
    >
      <header className="flex h-14 shrink-0 items-center justify-between pr-5 pl-6">
        <div className="flex items-center gap-2.5">
          <span className="text-sm">{tWin('dashboardTitle')}</span>
          <span className="text-muted-foreground">
            <Icon size={12} d="M4 6l4 4 4-4" />
          </span>
        </div>
        <HeaderTools sharing={false} />
      </header>
      <span aria-hidden className="text-muted-foreground absolute top-16 right-6 text-sm">
        «
      </span>
      <Thread stage={stage} />
      <Composer text={tWin('promptMain').slice(0, stage.typed)} />
    </section>
  );
}

/**
 * The app's chrome at board size, scaled to the column: the glass ring, the
 * sidebar, then the page.
 */
export function AppBoard({
  session,
  framed = true,
  children,
}: {
  /** A session to list first under Today, selected. */
  session?: string;
  /** false: no glass ring or border, for a host that draws the frame itself. */
  framed?: boolean;
  children: ReactNode;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const scale = useFitScale(frame);
  const app = (
    <div
      className={cn(
        'bg-background text-foreground relative flex size-full overflow-hidden',
        framed && 'rounded-xl border',
      )}
    >
      <Sidebar session={session} />
      {children}
    </div>
  );
  return (
    <div ref={frame} className="relative w-full" style={{ aspectRatio: `${W} / ${H}` }}>
      <div
        className="absolute top-0 left-0 origin-top-left"
        style={{ width: W, height: H, transform: `scale(${scale})` }}
      >
        {/* Glass ring: an 8px lip of the band showing through, then the app. */}
        {framed ? (
          <div className="bg-background/20 ring-border flex size-full rounded-2xl p-2 ring-1">
            {app}
          </div>
        ) : (
          app
        )}
      </div>
    </div>
  );
}

export function SessionWindow({
  className,
  framed,
  play,
}: {
  className?: string;
  framed?: boolean;
  /** Plays the script when true. Omitted: plays once when scrolled into view. */
  play?: boolean;
}) {
  const target = useRef<HTMLDivElement>(null);
  const stage = useScript(target, play);
  return (
    <div ref={target} className={className}>
      <AppBoard framed={framed}>
        <Session stage={stage} />
      </AppBoard>
    </div>
  );
}
