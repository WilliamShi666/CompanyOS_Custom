import { afterEach, describe, expect, test } from 'bun:test';
import { act, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { Window } from 'happy-dom';
import { useAutoScroll } from '@kortix/ui/internal/hooks/use-auto-scroll';

/**
 * A sent message sits at the top of the viewport with its reply filling the page under it, the
 * way ChatGPT and Claude.ai move a chat (KRTX-5238), through the real hook. The room under the
 * content belongs to the sent message, never to the agent being busy: the old hook sized a room
 * that appeared while the agent worked and vanished when it stopped, the reported jumping.
 */

const win = new Window({ width: 1000, height: 600 });
let frames: ((t: number) => void)[] = [];
/** Run the queued animation frames at each time (ms), in order. */
const runFrames = (...times: number[]) => {
  for (const t of times) {
    const due = frames;
    frames = [];
    act(() => due.forEach((cb) => cb(t)));
  }
};
/** A ResizeObserver a test fires by hand (`live().resize`), the way layout fires it. */
const observers = new Set<TestResizeObserver>();
class TestResizeObserver {
  constructor(private readonly callback: () => void) {}
  observe() {
    observers.add(this);
  }
  unobserve() {}
  disconnect() {
    observers.delete(this);
  }
  fire() {
    this.callback();
  }
}
Object.defineProperties(globalThis, {
  window: { value: win, configurable: true },
  document: { value: win.document, configurable: true },
  // Frames run only when a test runs them (`runFrames`), at the times it names.
  requestAnimationFrame: {
    value: (cb: (t: number) => void) => frames.push(cb),
    configurable: true,
  },
  cancelAnimationFrame: { value: () => {}, configurable: true },
  ResizeObserver: { value: TestResizeObserver, configurable: true },
  MutationObserver: { value: win.MutationObserver, configurable: true },
  IS_REACT_ACT_ENVIRONMENT: { value: true, configurable: true },
});

interface Rect {
  top: number;
  height: number;
}

const stubRect = (el: Element, rect: Rect) => {
  Object.defineProperty(el, 'getBoundingClientRect', {
    value: () => ({
      top: rect.top,
      bottom: rect.top + rect.height,
      height: rect.height,
      left: 0,
      right: 0,
      width: 0,
      x: rect.top,
      y: rect.top,
      toJSON: () => ({}),
    }),
    configurable: true,
  });
};

/** A viewport over `scrollHeight` px of content; `scrollTop` is a plain value the hook writes. */
const stubViewport = (el: Element, clientHeight: number, scrollHeight = clientHeight) => {
  let top = 0;
  Object.defineProperty(el, 'clientHeight', { value: clientHeight, configurable: true });
  Object.defineProperty(el, 'scrollHeight', { value: scrollHeight, configurable: true });
  Object.defineProperty(el, 'scrollTop', { get: () => top, set: (v: number) => (top = v), configurable: true });
};

/** The stubbed geometry of one fixture row. */

interface Row {
  id: string;
  top: number;
  height: number;
  /** Carries `data-turn-continues` (a compaction or the work after it). */
  continues?: boolean;
}

let autoRef: ReturnType<typeof useAutoScroll> | null = null;

function Harness({ rows }: { rows: Row[] }) {
  const auto = useAutoScroll({ hasContent: true });
  // Captured in an effect, not render: the test drives the hook's public
  // methods (scrollToBottom) from outside act() via this module-level ref.
  useEffect(() => {
    autoRef = auto;
  });
  return (
    <div ref={auto.scrollRef} data-test="scroll">
      <div ref={auto.contentRef} data-test="content">
        {rows.map((row) => (
          <div
            key={row.id}
            data-turn-id={row.id}
            data-turn-continues={row.continues ? '' : undefined}
          />
        ))}
        <div ref={auto.spacerElRef} data-test="spacer" />
      </div>
    </div>
  );
}

// DOM values are typed through the global document (lib.dom) while the
// runtime objects are happy-dom's — the same lie every happy-dom test here
// tells (game-of-life.test.tsx). `win` is only for the runtime globals above.
const host = document.createElement('div');
document.body.appendChild(host);
const root = createRoot(host);

/** Mount the fixture and stub the geometry `sizeRoom` reads. */
function mount(rows: Row[], viewport = 600, scrollHeight = viewport) {
  act(() => {
    root.render(<Harness rows={rows} />);
  });
  const content = host.querySelector('[data-test="content"]')!;
  const scroll = host.querySelector('[data-test="scroll"]')!;
  stubViewport(scroll, viewport, scrollHeight);
  const els = Array.from(content.querySelectorAll('[data-turn-id]'));
  for (const [i, row] of rows.entries()) stubRect(els[i]!, { top: row.top, height: row.height });
  // The spacer lives at the end of the content: its top edge is the content end.
  const end = rows.reduce((max, r) => Math.max(max, r.top + r.height), 0);
  stubRect(content.querySelector('[data-test="spacer"]')!, { top: end, height: 0 });
  return { content, scroll };
}

/**
 * A live layout: each row's rect and the spacer's follow `scrollTop`, `scrollHeight` is the
 * content plus the room, and a shorter content clamps `scrollTop` the way a browser does.
 */
function live(rows: { id: string; height: number }[], viewport = 600) {
  const heights = new Map(rows.map((row) => [row.id, row.height] as const));
  act(() => {
    root.render(<Harness rows={rows.map((row) => ({ id: row.id, top: 0, height: row.height }))} />);
  });
  const el = host.querySelector<HTMLElement>('[data-test="scroll"]')!;
  const content = host.querySelector('[data-test="content"]')!;
  const spacer = content.querySelector<HTMLElement>('[data-test="spacer"]')!;
  let top = 0;
  const contentEnd = () => [...heights.values()].reduce((sum, h) => sum + h, 0);
  const room = () => parseFloat(spacer.style.height || '0');
  const max = () => Math.max(0, contentEnd() + room() - viewport);
  Object.defineProperty(el, 'clientHeight', { value: viewport, configurable: true });
  Object.defineProperty(el, 'scrollHeight', { get: () => contentEnd() + room(), configurable: true });
  Object.defineProperty(el, 'scrollTop', { get: () => top, set: (v: number) => (top = Math.min(Math.max(0, v), max())), configurable: true });
  const rowEls = Array.from(content.querySelectorAll('[data-turn-id]'));
  const docTop = (id: string) => {
    let y = 0;
    for (const [rowId, h] of heights) {
      if (rowId === id) return y;
      y += h;
    }
    return y;
  };
  rows.forEach((row, i) => stubLive(rowEls[i]!, () => docTop(row.id) - top, () => heights.get(row.id)!));
  stubLive(spacer, () => contentEnd() - top, room);
  return {
    el,
    room,
    /** A settle, the way the content observer drives one. */
    settle: () => act(() => autoRef?.scrollToBottom()),
    /** A row changes height: the browser clamps first, then the observer settles. */
    resize: (id: string, height: number) => {
      heights.set(id, height);
      top = Math.min(top, max());
      act(() => observers.forEach((observer) => observer.fire()));
    },
    /** The reader scrolls: the scroll event follows the move. */
    scrollTo: (y: number) => {
      top = y;
      act(() => {
        el.dispatchEvent(new win.WheelEvent('wheel', { deltaY: -1 }) as unknown as Event);
        el.dispatchEvent(new win.Event('scroll') as unknown as Event);
      });
    },
  };
}

const stubLive = (el: Element, top: () => number, height: () => number) => {
  Object.defineProperty(el, 'getBoundingClientRect', {
    value: () => ({ top: top(), bottom: top() + height(), height: height(), left: 0, right: 0, width: 0, x: 0, y: top(), toJSON: () => ({}) }),
    configurable: true,
  });
};

/** The spacer height after a settle (`scrollToBottom` drives one). */
function spacerHeight(): string | null {
  const spacer = host.querySelector<HTMLElement>('[data-test="spacer"]');
  act(() => autoRef?.scrollToBottom());
  return spacer?.style.height ?? null;
}

afterEach(async () => {
  await act(async () => root.render(null));
  autoRef = null;
  frames = [];
});

describe('a sent message sits at the top, its reply fills the page under it', () => {
  test('a session opened from the list ends with the 24 px gap only', () => {
    mount([
      { id: 'u0', top: 0, height: 400 },
      { id: 'u1', top: 400, height: 40 },
    ]);
    expect(spacerHeight()).toBe('24px');
  });

  test('a send leaves one page under the sent message: 600 − 16 − 40 = 544 px', () => {
    mount([
      { id: 'u0', top: 0, height: 400 },
      { id: 'u1', top: 400, height: 40 },
    ]);
    act(() => autoRef?.anchorTurn('u1'));
    expect(spacerHeight()).toBe('544px');
  });

  test('the room shrinks as the reply grows, so the content height and the screen stay put', () => {
    const rows = [
      { id: 'u0', top: 0, height: 400 },
      { id: 'u1', top: 400, height: 40 },
    ];
    mount(rows);
    act(() => autoRef?.anchorTurn('u1'));
    expect(spacerHeight()).toBe('544px');
    // The reply streamed 200 px, the turn ended, another agent's report folded in under it.
    mount([
      { id: 'u0', top: 0, height: 400 },
      { id: 'u1', top: 400, height: 240 },
      { id: 'report', top: 640, height: 20, continues: true },
    ]);
    expect(spacerHeight()).toBe('324px');
  });

  test('a turn above the view that shrinks never opens blank space under the content', () => {
    // A live layout: rects follow scrollTop, scrollHeight is the content plus the room.
    const page = live([{ id: 'u0', height: 400 }, { id: 'u1', height: 900 }]);
    act(() => autoRef?.anchorTurn('u1'));
    page.settle();
    // 900 px of reply: more than the page, so only the gap, and the view at the end (1324 − 600).
    expect(page.room()).toBe(24);
    expect(page.el.scrollTop).toBe(724);
    // The turn above scrolls out and stands in 80 px shorter, three times: the browser clamps
    // the view, so the lines on screen stay put and the end stays the end.
    for (const height of [320, 240, 160]) {
      page.resize('u0', height);
      expect(page.room()).toBe(24);
      expect(page.el.scrollHeight - page.el.scrollTop - page.el.clientHeight).toBe(0);
    }
    expect(page.el.scrollTop).toBe(484);
  });

  test('the sent message stays where the glide lands: a long reply runs on below, the chevron offers its end', () => {
    const page = live([{ id: 'u0', height: 400 }, { id: 'u1', height: 40 }]);
    act(() => autoRef?.anchorTurn('u1'));
    runFrames(0, 225, 450);
    // At the top: 400 px above it, then the page of room under it (600 − 16 − 40).
    expect(page.el.scrollTop).toBe(384);
    expect(page.el.dataset.follow).toBe('false');
    // The reply streams 1500 px: the view does not follow it.
    page.resize('u1', 1540);
    expect(page.el.scrollTop).toBe(384);
    expect(autoRef?.showScrollButton).toBe(true);
  });

  test('a reply longer than the page leaves only the gap, and the viewport glides to the end', () => {
    const { scroll } = mount([{ id: 'u0', top: 0, height: 2000 }], 600, 2000);
    act(() => autoRef?.anchorTurn('u0'));
    expect(spacerHeight()).toBe('24px');
    expect((scroll as HTMLElement).dataset.follow).toBe('true');
    runFrames(0, 225, 450);
    expect((scroll as HTMLElement).scrollTop).toBe(1400);
  });

  test('the send glide eases toward the end and re-aims when the end moves mid-glide', () => {
    const { scroll } = mount([{ id: 'u0', top: 0, height: 2000 }], 600, 2000);
    const el = scroll as HTMLElement;
    act(() => autoRef?.anchorTurn('u0'));
    runFrames(0, 225);
    // Halfway in time is 87.5% of the way on the ease-out curve: 1400 × 0.875.
    expect(el.scrollTop).toBe(1225);
    // The reply grew 300 px during the glide: it lands on the new end, not the old one.
    Object.defineProperty(scroll, 'scrollHeight', { value: 2300, configurable: true });
    runFrames(450);
    expect(el.scrollTop).toBe(1700);
  });

  test('the send glide waits for the sent message to render', () => {
    const { scroll } = mount([{ id: 'u0', top: 0, height: 2000 }], 600, 2000);
    act(() => autoRef?.anchorTurn('later'));
    runFrames(0, 450);
    expect((scroll as HTMLElement).scrollTop).toBe(0);
  });
});
