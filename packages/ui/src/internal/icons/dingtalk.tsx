'use client';

import { cn } from '../lib/utils';

/** DingTalk brand blue (dingtalk.com brand guidelines). */
export const DINGTALK_BLUE = '#0089FF';

/**
 * Minimal DingTalk winged-lightning mark in a 24 × 24 box: a brand-blue rounded
 * crest carrying the iconic diagonal wing and lightning bolt silhouette.
 */
export const DingTalk = ({ className }: { className?: string }) => (
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" className={cn('size-4', className)} aria-hidden="true">
    <path
      fill={DINGTALK_BLUE}
      d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm5.95 8.18c-.26 1.01-.96 2.18-1.92 3.16l1.39.32-3.41 4.86.88-3.44-1.76-.38.86-1.92c-1.8.23-3.68-.18-5.05-1.1-.92-.62-1.48-1.35-1.69-2.06l5.65 1.07-5.8-2.4c-.16-.79-.05-1.58.29-2.21 2.79 1.62 6.13 2.75 9.21 2.66.63-.02 1.15.32 1.35.92.06.17.06.35 0 .52z"
    />
  </svg>
);
