'use client';

import { useCallback, useRef, useState } from 'react';

/** How far outside the viewport a card mounts its live preview. */
export const THUMBNAIL_NEAR_MARGIN = '400px';

/**
 * True once the element comes within `THUMBNAIL_NEAR_MARGIN` of the
 * viewport, and from then on. A grid page holds up to 500 cards (KRTX-1723),
 * and every live preview fetches and renders its file: 500 at once froze the
 * page. Without IntersectionObserver every card mounts its preview.
 */
export function useNearViewport<T extends Element>(): [(node: T | null) => void, boolean] {
  const [near, setNear] = useState(false);
  const observer = useRef<IntersectionObserver | null>(null);
  const ref = useCallback((node: T | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!node) return;
    if (typeof IntersectionObserver === 'undefined') {
      setNear(true);
      return;
    }
    observer.current = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.current?.disconnect();
        observer.current = null;
        setNear(true);
      },
      { rootMargin: THUMBNAIL_NEAR_MARGIN },
    );
    observer.current.observe(node);
  }, []);
  return [ref, near];
}
