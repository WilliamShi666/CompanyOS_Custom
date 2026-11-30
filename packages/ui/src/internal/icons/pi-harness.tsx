'use client';

import { cn } from '../lib/utils';

// Third-party brand colors, from the vendor's mark (https://pi.dev/logo.svg).
const PI_CORAL = '#F09082';
const PI_BLUE = '#4D9ABF';
const PI_GOLD = '#F1BE58';

/** The Pi mark: the geometric pixel pi glyph in official vendor colors. */
export const PiHarness = ({ className }: { className?: string }) => (
  <svg
    viewBox="0 0 800 800"
    xmlns="http://www.w3.org/2000/svg"
    aria-hidden="true"
    className={cn('size-4', className)}
  >
    <path fill={PI_CORAL} d="M165.29 165.29H517.36V400H400V282.65H165.29Z" />
    <path fill={PI_BLUE} d="M165.29 282.65H282.65V400H400V517.36H282.65V634.72H165.29Z" />
    <path fill={PI_GOLD} d="M517.36 400H634.72V634.72H517.36Z" />
  </svg>
);
