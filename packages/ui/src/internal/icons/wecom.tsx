'use client';

import { cn } from '../lib/utils';

/** WeCom (Enterprise WeChat) brand blue (work.weixin.qq.com brand guidelines). */
export const WECOM_BLUE = '#2782D7';

/**
 * Minimal WeCom (Enterprise WeChat) work-chat mark in a 24 × 24 box: a crisp
 * brand-blue enterprise speech bubble paired with WeChat green accent nodes.
 */
export const WeCom = ({ className }: { className?: string }) => (
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" className={cn('size-4', className)} aria-hidden="true">
    <path
      fill={WECOM_BLUE}
      d="M12 2.5C6.48 2.5 2 6.45 2 11.3c0 2.76 1.46 5.22 3.74 6.84l-.93 3.16 3.43-1.74c1.17.34 2.44.54 3.76.54 5.52 0 10-3.95 10-8.8S17.52 2.5 12 2.5z"
    />
    <circle cx="8.7" cy="10.8" r="1.45" fill="#FFFFFF" />
    <circle cx="15.3" cy="10.8" r="1.45" fill="#FFFFFF" />
    <circle cx="12" cy="14.2" r="1.35" fill="#07C160" />
  </svg>
);
