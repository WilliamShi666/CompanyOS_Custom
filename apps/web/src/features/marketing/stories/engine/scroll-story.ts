/**
 * The scroll engine every story runs on. The story's section is `screens + 1`
 * viewports tall and its stage sticks to the viewport, so scrolling the
 * section moves one number, `t`, from 0 to `screens`. The engine reads `t` on
 * every scroll frame and hands it to the scene, which draws the whole picture
 * from `t` alone: the page is the same picture at the same scroll position,
 * forwards or backwards.
 *
 * The engine owns what every story shares: the captions, the progress dots,
 * the last frame (the call to action), the scroll hint, reduced motion and
 * the frame loop. The scene owns its art. `ScrollStory` (../scroll-story.tsx)
 * renders the parts this file looks up by `data-part`.
 *
 * Progress: the first time the scroll passes 25, 50 or 75 percent of the way
 * to the last frame, and when the last frame starts to show (100), the root
 * dispatches a bubbling `storyprogress` event with `{ percent }`. The engine
 * sends nothing anywhere; the shell turns it into analytics.
 */
import { clamp, ramp, span } from './motion';

export type Timeline = {
  /** Screens of scroll. `t` runs from 0 to this. */
  screens: number;
  /** When each caption shows, `[from, to]` in story units, in caption order. */
  captions: readonly (readonly [number, number])[];
  /** With reduced motion, each screen shows one still: the `t` to draw for screen 0, 1, … (one per screen). */
  rest: readonly number[];
  /** When the last frame (title and actions) fades in. It takes 0.14. */
  final: number;
};

export type Frame = {
  /** Story time: the scroll position, or the screen's still with reduced motion. */
  t: number;
  /** The scroll position itself, 0 to `screens`. */
  raw: number;
  /** Stage size in CSS pixels, and the canvas pixel ratio (at most 2). */
  W: number;
  H: number;
  DPR: number;
  reduced: boolean;
};

/** The bubbling DOM event the root dispatches at each progress mark. */
export const STORY_PROGRESS_EVENT = 'storyprogress';
export type StoryProgressDetail = { percent: 25 | 50 | 75 | 100 };
const PROGRESS_MARKS = [25, 50, 75, 100] as const;

export type Scene = {
  /** The stage changed size. Size canvases here. */
  resize?(W: number, H: number, DPR: number): void;
  draw(frame: Frame): void;
  destroy?(): void;
};

/** Look up one part of the story by its `data-part` name. A missing part is a bug in the story's markup. */
export type Part = <T extends Element = HTMLElement>(name: string) => T;
/** Every element with this `data-part` name, in document order. */
export type Parts = <T extends Element = HTMLElement>(name: string) => T[];

export function mountScrollStory(
  root: HTMLElement,
  timeline: Timeline,
  makeScene: (part: Part, parts: Parts) => Scene,
): () => void {
  const part: Part = <T extends Element = HTMLElement>(name: string) => {
    const el = root.querySelector<T>(`[data-part="${name}"]`);
    if (!el) throw new Error(`scroll story: missing part ${name}`);
    return el;
  };
  const parts: Parts = <T extends Element = HTMLElement>(name: string) => [
    ...root.querySelectorAll<T>(`[data-part="${name}"]`),
  ];

  const stage = part('stage');
  const final = part('final');
  const hint = part('hint');
  const captions = parts('caption');
  const dots = parts('dot');
  const scene = makeScene(part, parts);
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const { screens, rest } = timeline;

  let W = 0,
    H = 0,
    DPR = 1;
  let queued = false,
    lastSeg = -1,
    marked = 0;

  function size() {
    DPR = Math.min(devicePixelRatio || 1, 2);
    W = stage.clientWidth;
    H = stage.clientHeight;
    scene.resize?.(W, H, DPR);
  }

  function render() {
    queued = false;
    const box = root.getBoundingClientRect();
    const raw = clamp(-box.top / Math.max(1, root.offsetHeight - H)) * screens;
    const reduced = reduce.matches;
    let t = raw;
    if (reduced) {
      const seg = Math.min(screens - 1, Math.floor(raw));
      t = rest[seg] ?? raw;
      if (seg !== lastSeg && lastSeg !== -1)
        stage.animate([{ opacity: 0.35 }, { opacity: 1 }], { duration: 300, easing: 'ease-out' });
      lastSeg = seg;
    }

    scene.draw({ t, raw, W, H, DPR, reduced });

    const fv = ramp(t, timeline.final, timeline.final + 0.14);
    final.style.opacity = fv.toFixed(3);
    final.style.visibility = fv > 0.01 ? 'visible' : 'hidden';
    final.inert = fv < 0.5;

    captions.forEach((cap, i) => {
      const [a, b] = timeline.captions[i] ?? [-1, -1];
      cap.style.opacity = span(t, a, b).toFixed(3);
    });
    let active = 0;
    timeline.captions.forEach(([a], i) => {
      if (t >= a) active = i;
    });
    if (t >= timeline.final) active = timeline.captions.length;
    dots.forEach((d, i) => (d.dataset.on = String(i === active)));
    hint.style.opacity = (1 - ramp(raw, 0.04, 0.25)).toFixed(3);

    while (
      marked < PROGRESS_MARKS.length &&
      raw >= (timeline.final * PROGRESS_MARKS[marked]!) / 100
    ) {
      const detail: StoryProgressDetail = { percent: PROGRESS_MARKS[marked]! };
      root.dispatchEvent(new CustomEvent(STORY_PROGRESS_EVENT, { bubbles: true, detail }));
      marked++;
    }
  }

  const ask = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(render);
  };
  const resize = new ResizeObserver(() => {
    size();
    ask();
  });
  resize.observe(stage);
  addEventListener('scroll', ask, { passive: true });
  reduce.addEventListener('change', ask);
  size();
  render();
  return () => {
    resize.disconnect();
    removeEventListener('scroll', ask);
    reduce.removeEventListener('change', ask);
    scene.destroy?.();
  };
}
