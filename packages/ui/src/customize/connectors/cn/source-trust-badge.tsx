'use client';

import type { DiscoverConnector } from '@kortix/sdk';

import { useLocale } from '../../../i18n';
import { Badge } from '../../../primitives/badge';

export type SourceTrust = NonNullable<DiscoverConnector['sourceTrust']>;

const TRUST_LABELS: Record<SourceTrust, { en: string; zh: string }> = {
  official_direct: { en: 'Official Direct', zh: '官方直连' },
  managed_plaza: { en: 'Managed Plaza', zh: '第三方广场托管' },
  builtin_adapter: { en: 'Built-in Adapter', zh: '内置适配' },
};

export function sourceTrustLabel(trust: SourceTrust, locale = 'en'): string {
  const entry = TRUST_LABELS[trust];
  return locale.toLowerCase().startsWith('zh') ? entry.zh : entry.en;
}

/** Subtle hairline metadata badge naming how a China ecosystem connector handles traffic. */
export function SourceTrustBadge({
  sourceTrust,
  className,
}: {
  sourceTrust?: SourceTrust;
  className?: string;
}) {
  const locale = useLocale();
  if (!sourceTrust) return null;
  return (
    <Badge
      variant="outline"
      size="xs"
      data-slot="source-trust-badge"
      data-trust={sourceTrust}
      className={className}
    >
      {sourceTrustLabel(sourceTrust, locale)}
    </Badge>
  );
}
