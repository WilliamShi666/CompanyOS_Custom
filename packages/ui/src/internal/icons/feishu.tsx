'use client';

import { cn } from '../lib/utils';

/** Feishu / Lark brand blue (open.feishu.cn / larksuite.com brand guidelines). */
export const FEISHU_BLUE = '#3370FF';

/**
 * Minimal Feishu / Lark bird-wing mark in a 24 × 24 box: the three folded-paper
 * wing facets in brand mint, Feishu blue, and deep blue.
 */
export const Feishu = ({ className }: { className?: string }) => (
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" className={cn('size-4', className)} aria-hidden="true">
    <path fill="#00D6B9" d="M3.2 4.4c4.7 1.3 8.8 3.9 11.9 7.4L9.2 15C6.1 12.1 4 8.4 3.2 4.4z" />
    <path fill="#3370FF" d="M3.2 4.4c1 5.6 4.1 10.6 8.8 13.8l9.2-5.4c-3.9-1.1-7.4-3.2-10.2-6L3.2 4.4z" />
    <path fill="#1456F0" d="M9.2 15l2.8 3.2c3.5 1.7 7.4 1.5 9.2-5.4L9.2 15z" />
  </svg>
);
