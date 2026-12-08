'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  BOTTOM_GAP_PX,
  OWN_SCROLL_MS,
  chevronVisible,
  isAtEnd,
  keyScrollIntentFor,
  prefersReducedMotion,
  roomUnderSent,
  shouldReleaseFollow,
} from './use-auto-scroll-physics';

export {
  AT_END_PX,
  BOTTOM_GAP_PX,
  CHEVRON_PX,
  OWN_SCROLL_MS,
  SENT_TOP_PX,
  chevronVisible,
  classifyScrollKey,
  isAtEnd,
  isEditableTarget,
  isSpaceActivatedTarget,
  keyScrollIntentFor,
  roomUnderSent,
  shouldReleaseFollow,
} from './use-auto-scroll-physics';
export type { ScrollKeyIntent } from './use-auto-scroll-physics';

/**
 * useAutoScroll — the session transcript, the way ChatGPT and Claude.ai move it.
 *
 * THE SEND. A message the person sends glides to the top of the viewport, and the reply fills
 * the empty page under it. The room under the content (`spacerElRef`, `roomUnderSent`) is one
 * viewport minus everything from the sent message down: as the reply grows, the room shrinks by
 * the same amount, so nothing on screen moves until the reply fills the page. Where the glide
 * lands, the view stays, the way Claude.ai keeps it: a reply longer than the page runs on below
 * and the chevron offers its end; reaching the end follows again. The room belongs to the sent
 * message, not to the agent being busy:
 * a turn start, a turn end, a folded row or a report from another agent never adds or removes
 * it (KRTX-5238), and it lasts until the next send. That is the only room: when content leaves,
 * the browser clamps the view, and the room never grows to hold a view in place. A turn above the
 * view changes height as it scrolls out (`turn-viewport.tsx` stands it in at its measured
 * height), and a room that held the view through that grew by each change: the text crept up and
 * blank space opened under it with every scroll. A session opened from the list has no sent
 * message: its content ends with the bottom gap (`BOTTOM_GAP_PX`) and opens at the end.
 *
 * THE RULE — follow. `follow` is true when the reader is at the end. While it is true, every
 * layout change (content grew, a row folded, the viewport resized) puts the viewport back at the
 * end in the same observer callback, so the newest line never leaves the screen. `follow`
 * becomes false on READER intent — a wheel, touch or keyboard scroll up — and true again when
 * the reader comes back to the end (wheel, touch, keys, the chevron) or sends. Keys are read on
 * `document`: the transcript is not focusable, so a key that scrolls it is never delivered to it.
 *
 * It also becomes false for a scroll AWAY from the end that this hook did not make and that no
 * layout change explains (`shouldReleaseFollow`): find-in-page, `scrollIntoView` and a test
 * driver move the viewport without an input event, and following through one of those puts the
 * reader straight back. Our own writes are tagged, and a scroll whose `scrollHeight` or
 * `clientHeight` changed in the same breath is a clamp, never intent.
 *
 * THE MOTION. Following is an instant write: a smooth one would lag streamed text. A send and
 * the chevron glide to the end, one `scrollTop` write per frame along an ease-out curve that
 * re-aims at the end every frame, so content that grows during the glide never stalls it or cuts
 * it short. (Native smooth scrolling restarts on every re-aim: under a streaming reply it stood
 * still, then the end of its window jumped the whole way in one frame.) A send's glide starts
 * when the sent message renders, not at the click.
 *
 * Direct DOM writes only (`el.scrollTop`) — never React state on the hot path. The one piece of
 * state is the chevron.
 */

/** How long a glide to the end takes (a send, the chevron). */
const GLIDE_MS = 450;
/** A sent message that never renders (a failed paint) does not hold its glide longer than this. */
const SENT_WAIT_MS = 1000;

interface UseAutoScrollOptions {
  /** True once the scroll area is mounted with content — the refs are null until then (the
   *  area is conditionally rendered), so the observers and listeners attach on this edge. */
  hasContent?: boolean;
}

interface UseAutoScrollReturn {
  scrollRef: React.RefObject<HTMLDivElement | null>;
  contentRef: React.RefObject<HTMLDivElement | null>;
  /** The room under the last turn: one page under a sent message, else the bottom gap. */
  spacerElRef: React.RefObject<HTMLDivElement | null>;
  showScrollButton: boolean;
  /** Go to the end now (instant) and follow from here. */
  scrollToBottom: () => void;
  /** The chevron: glide to the end and follow from here. */
  smoothScrollToAbsoluteBottom: () => void;
  /** A send: the message glides to the top of the viewport, its reply fills the page under it,
   *  and the view stays where the glide lands. */
  anchorTurn: (turnId: string) => void;
  /** Open at the TOP and stay there (a sub-session viewed from its start): follow is off until
   *  the reader comes to the end themselves. */
  startAtTop: () => void;
}

function distanceFromEnd(el: HTMLElement): number {
  return el.scrollHeight - el.scrollTop - el.clientHeight;
}

export function useAutoScroll({ hasContent = false }: UseAutoScrollOptions = {}): UseAutoScrollReturn {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const spacerElRef = useRef<HTMLDivElement>(null);
  const [showScrollButton, setShowScrollButton] = useState(false);

  /** THE RULE's one bit. Starts true: a session opens at its end. */
  const followRef = useRef(true);
  /** The message sent from here: the room under the content keeps it at the top. Found by its
   *  `data-turn-id` once it renders, then held by element, so a re-minted id keeps it. */
  const sentIdRef = useRef<string | null>(null);
  const sentElRef = useRef<HTMLElement | null>(null);
  /** The glide in flight: where it started and when (the first frame's time), or null. */
  const glideRef = useRef<{ from: number; start: number | null } | null>(null);
  const glideFrameRef = useRef(0);
  /** A send waits to glide until its message renders: since when, or null. */
  const sendWaitRef = useRef<number | null>(null);
  /** Until when a `scroll` event is OUR OWN write rather than something that moved the viewport
   *  out from under us (`shouldReleaseFollow`). A window, not a boolean: a `scrollTop` write is
   *  delivered as an event on a later frame. */
  const ownScrollUntilRef = useRef(0);
  const markOwnScroll = useCallback((ms: number) => {
    ownScrollUntilRef.current = Math.max(ownScrollUntilRef.current, performance.now() + ms);
  }, []);

  /** The one bit, with its reason, mirrored onto the scroll element as `data-follow` /
   *  `data-follow-why`, so "why did it stop following?" is never a guess. */
  const setFollow = useCallback((next: boolean, why: string) => {
    followRef.current = next;
    const el = scrollRef.current;
    if (el) {
      el.dataset.follow = String(next);
      el.dataset.followWhy = why;
    }
  }, []);

  /** The sent message's element, or null when none is on screen. */
  const sentElement = useCallback((): HTMLElement | null => {
    const held = sentElRef.current;
    if (held?.isConnected) return held;
    const id = sentIdRef.current;
    const turns = id ? contentRef.current?.querySelectorAll<HTMLElement>('[data-turn-id]') : undefined;
    sentElRef.current = Array.from(turns ?? []).find((turn) => turn.dataset.turnId === id) ?? null;
    return sentElRef.current;
  }, []);

  /** Size the room under the content (`roomUnderSent`). */
  const sizeRoom = useCallback(() => {
    const el = scrollRef.current;
    const spacer = spacerElRef.current;
    if (!spacer) return;
    const sent = el ? sentElement() : null;
    const tail = sent ? spacer.getBoundingClientRect().top - sent.getBoundingClientRect().top : null;
    const room = roomUnderSent({ viewport: el?.clientHeight ?? 0, tail });
    if (spacer.style.height !== `${room}px`) spacer.style.height = `${room}px`;
  }, [sentElement]);

  const stopGlide = useCallback(() => {
    glideRef.current = null;
    sendWaitRef.current = null;
    if (glideFrameRef.current) cancelAnimationFrame(glideFrameRef.current);
    glideFrameRef.current = 0;
  }, []);

  /** Glide to the end over `GLIDE_MS`, re-aiming every frame; reduced motion goes at once. A
   *  send's glide (`pin`) leaves the sent message where it lands: the view stops following. */
  const glide = useCallback((pin = false) => {
    const el = scrollRef.current;
    stopGlide();
    if (!el) return;
    if (prefersReducedMotion()) {
      markOwnScroll(OWN_SCROLL_MS);
      el.scrollTop = el.scrollHeight - el.clientHeight;
      if (pin) setFollow(false, 'sent');
      return;
    }
    const current = { from: el.scrollTop, start: null as number | null };
    glideRef.current = current;
    const step = (now: number) => {
      if (glideRef.current !== current) return;
      current.start ??= now;
      const progress = Math.min(1, (now - current.start) / GLIDE_MS);
      const eased = 1 - (1 - progress) ** 3;
      const end = el.scrollHeight - el.clientHeight;
      markOwnScroll(OWN_SCROLL_MS);
      el.scrollTop = current.from + (end - current.from) * eased;
      if (progress < 1) glideFrameRef.current = requestAnimationFrame(step);
      else {
        glideRef.current = null;
        if (pin) setFollow(false, 'sent');
      }
    };
    glideFrameRef.current = requestAnimationFrame(step);
  }, [stopGlide, markOwnScroll, setFollow]);

  /** Size the room, then put a following viewport at the end. */
  const settle = useCallback(() => {
    sizeRoom();
    const el = scrollRef.current;
    if (!el) return;
    if (!followRef.current) {
      // A view that does not follow (a pinned send, a reader above the end) is offered the end.
      setShowScrollButton(chevronVisible(distanceFromEnd(el) - (spacerElRef.current?.offsetHeight ?? BOTTOM_GAP_PX)));
      return;
    }
    // A send glides once its message renders, and then stays where it lands.
    const waitedSince = sendWaitRef.current;
    if (waitedSince !== null) {
      if (sentElement() || performance.now() - waitedSince > SENT_WAIT_MS) glide(true);
      return;
    }
    // A glide in flight re-aims at the end on its next frame.
    if (glideRef.current) return;
    const end = el.scrollHeight - el.clientHeight;
    if (Math.abs(el.scrollTop - end) <= 0.5) return;
    markOwnScroll(OWN_SCROLL_MS);
    el.scrollTop = end;
  }, [sizeRoom, sentElement, glide, markOwnScroll]);

  const goToEnd = useCallback(
    (behavior: ScrollBehavior, why: string) => {
      const el = scrollRef.current;
      setFollow(true, why);
      setShowScrollButton(false);
      if (!el) return;
      // Size the room first: the end is where the content ends with it.
      sizeRoom();
      if (behavior === 'smooth') {
        glide();
        return;
      }
      stopGlide();
      markOwnScroll(OWN_SCROLL_MS);
      el.scrollTop = el.scrollHeight - el.clientHeight;
    },
    [setFollow, markOwnScroll, sizeRoom, glide, stopGlide],
  );

  const scrollToBottom = useCallback(() => goToEnd('auto', 'end'), [goToEnd]);
  const smoothScrollToAbsoluteBottom = useCallback(() => goToEnd('smooth', 'chevron'), [goToEnd]);
  const anchorTurn = useCallback(
    (turnId: string) => {
      sentIdRef.current = turnId;
      sentElRef.current = null;
      stopGlide();
      setFollow(true, 'send');
      setShowScrollButton(false);
      sendWaitRef.current = performance.now();
      // Already rendered (a retry of a bubble on screen): glide now.
      settle();
    },
    [stopGlide, setFollow, settle],
  );
  const startAtTop = useCallback(() => {
    const el = scrollRef.current;
    setFollow(false, 'start-at-top');
    if (el) {
      stopGlide();
      markOwnScroll(OWN_SCROLL_MS);
      el.scrollTop = 0;
    }
  }, [setFollow, markOwnScroll, stopGlide]);

  useEffect(() => stopGlide, [stopGlide]);

  // ── Layout observers: content + viewport → settle ──────────────────────
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    // ResizeObserver fires after layout for the content box (text streamed, a row appeared or
    // folded, an image loaded) and the viewport (panel resized, composer grew). A DOM change
    // that keeps the content box's size changes no end, so no MutationObserver is needed.
    const ro = new ResizeObserver(() => settle());
    ro.observe(content);
    ro.observe(el);
    settle();
    return () => ro.disconnect();
  }, [settle, hasContent]);

  // ── Reader intent ─────────────────────────────────────────────────────
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const leaveEnd = (why: string) => {
      if (!followRef.current) return;
      stopGlide();
      setFollow(false, why);
    };
    const updateChevron = () => {
      if (followRef.current) {
        setShowScrollButton(false);
        return;
      }
      setShowScrollButton(chevronVisible(distanceFromEnd(el) - (spacerElRef.current?.offsetHeight ?? BOTTOM_GAP_PX)));
    };
    const maybeResume = (why: string) => {
      if (isAtEnd(distanceFromEnd(el))) {
        setFollow(true, why);
        setShowScrollButton(false);
      }
    };

    // Wheel: up = intent to leave; down = intent, and resumes at the end.
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) leaveEnd('wheel-up');
      requestAnimationFrame(() => {
        if (e.deltaY > 0) maybeResume('wheel-down');
        updateChevron();
      });
    };
    // Touch: any move is intent; a downward swipe that reaches the end resumes.
    let touchStartY = 0;
    const onTouchStart = (e: TouchEvent) => {
      touchStartY = e.touches[0]?.clientY ?? 0;
    };
    const onTouchMove = (e: TouchEvent) => {
      const dy = touchStartY - (e.touches[0]?.clientY ?? 0);
      if (dy < -6) leaveEnd('touch-up');
      requestAnimationFrame(() => {
        if (dy > 6) maybeResume('touch-down');
        updateChevron();
      });
    };
    // Keyboard scrolling, on `document` in the capture phase: the transcript carries no
    // tabindex, so the browser delivers the key to <body> or to whatever holds focus.
    const onKeyDown = (e: KeyboardEvent) => {
      // A session tab kept mounted but off-screen (`hidden`) must not react to a key aimed at
      // the visible transcript.
      if (el.clientHeight === 0) return;
      const intent = keyScrollIntentFor(e);
      if (!intent) return;
      if (intent === 'end') {
        // "Go to the end": a transcript that is still growing moves the end away from the
        // browser's own animation, so the reader would press End and never get follow back.
        goToEnd('auto', 'key-end');
        return;
      }
      if (intent === 'up') leaveEnd('key-up');
      requestAnimationFrame(() => {
        if (intent === 'down') maybeResume('key-down');
        updateChevron();
      });
    };
    // Scroll: NOT an intent signal. The transcript hides its scrollbar, so every reader scroll
    // arrives as wheel, touch or keys above; what reaches this listener is our own writes, the
    // browser clamping `scrollTop` when content shrinks, and tools that move the viewport.
    let lastTop = el.scrollTop;
    let lastScrollHeight = el.scrollHeight;
    let lastClientHeight = el.clientHeight;
    const onScroll = () => {
      const top = el.scrollTop;
      const movedTowardEnd = top >= lastTop;
      const geometryChanged = el.scrollHeight !== lastScrollHeight || el.clientHeight !== lastClientHeight;
      lastTop = top;
      lastScrollHeight = el.scrollHeight;
      lastClientHeight = el.clientHeight;
      // Never fight a scroll we did not make. See `shouldReleaseFollow`.
      if (
        shouldReleaseFollow({
          following: followRef.current,
          // A glide writes every frame, and a busy main thread can deliver one of its scroll
          // events after the write's window: the glide's frames are ours while it runs.
          ours: performance.now() < ownScrollUntilRef.current || glideRef.current !== null || sendWaitRef.current !== null,
          geometryChanged,
          distanceFromEnd: distanceFromEnd(el),
        })
      ) {
        setFollow(false, 'scroll-away');
      }
      // Re-arm only when the viewport ARRIVED at the end moving toward it: the first frame of a
      // keyboard scroll up is 2-3px off the end, inside AT_END_PX.
      if (!followRef.current && movedTowardEnd && isAtEnd(distanceFromEnd(el))) {
        setFollow(true, 'scroll-to-end');
      }
      updateChevron();
    };
    el.dataset.follow = String(followRef.current);

    el.addEventListener('wheel', onWheel, { passive: true });
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: true });
    document.addEventListener('keydown', onKeyDown, { capture: true, passive: true });
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      document.removeEventListener('keydown', onKeyDown, { capture: true });
      el.removeEventListener('scroll', onScroll);
    };
  }, [goToEnd, hasContent, setFollow, stopGlide]);

  return {
    scrollRef,
    contentRef,
    spacerElRef,
    showScrollButton,
    scrollToBottom,
    smoothScrollToAbsoluteBottom,
    anchorTurn,
    startAtTop,
  };
}
