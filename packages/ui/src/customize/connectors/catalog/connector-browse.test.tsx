import type { DiscoverConnector } from '@kortix/sdk';
import { describe, expect, test } from 'bun:test';
import { IntlTestProvider as NextIntlClientProvider } from '../../../test-utils/intl';
import { renderToStaticMarkup } from 'react-dom/server';
import en from '../../../../../../apps/web/translations/en.json';
import { catalogEntryFromDiscover } from './catalog-entry';
import type { CatalogState } from './use-catalog';
import { ConnectorBrowse } from './connector-browse';

/**
 * The All tab shows the project's own connectors above the catalogue
 * (KRTX-2531). When a slug search is answered only by those own connectors —
 * the catalogue has none — the catalogue's "No matches" card must not
 * contradict the result sitting directly above it.
 *
 * The page-level composition (which connectors join the tab, and when the
 * suppression turns on) is verified on the local stack with journey
 * `conn-add-http-mcp`; this pins the browse half of the contract.
 */
function searchingEmptyState(): CatalogState {
  return {
    entries: [],
    total: 0,
    activeQuery: 'dogfood',
    sections: [],
    isLoading: false,
    isRefreshing: false,
    isError: false,
    error: null,
    hasMore: false,
    isLoadingMore: false,
    loadMore: () => {},
    refetch: () => {},
  };
}

function renderBrowse(suppressNoMatch: boolean): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
      <ConnectorBrowse
        state={searchingEmptyState()}
        connectedKeys={new Set()}
        hrefFor={() => '/app'}
        install={{ ready: true, canWrite: false, pendingKey: null, onInstall: () => {} }}
        emptyTitle="Nothing here yet"
        emptyDescription="Browse the catalogue."
        suppressNoMatch={suppressNoMatch}
      />
    </NextIntlClientProvider>,
  );
}

describe('ConnectorBrowse suppressNoMatch', () => {
  test('a search with no catalogue matches says "No matches"', () => {
    expect(renderBrowse(false)).toContain('No matches for');
  });

  test('the own-connectors section above suppresses the contradictory "No matches"', () => {
    const html = renderBrowse(true);
    expect(html).not.toContain('No matches for');
  });
});

describe('ConnectorBrowse bilingual display names', () => {
  const cnConnector: DiscoverConnector = {
    id: 'cn_amap',
    kind: 'mcp',
    slug: 'amap',
    name: 'Amap',
    displayNameZh: '高德地图',
    displayNameEn: 'Amap',
    description: null,
    url: null,
    icon: null,
    domain: 'amap.com',
    categories: ['china-ecosystem'],
    feeds: ['kortix'],
    popularity: null,
  };

  const populatedState = (): CatalogState => ({
    entries: [catalogEntryFromDiscover(cnConnector)],
    total: 1,
    activeQuery: '',
    sections: [],
    isLoading: false,
    isRefreshing: false,
    isError: false,
    error: null,
    hasMore: false,
    isLoadingMore: false,
    loadMore: () => {},
    refetch: () => {},
  });

  test('renders "中文名 (English Name)" in English locale and "中文名" in zh locale', () => {
    const enHtml = renderToStaticMarkup(
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
        <ConnectorBrowse
          state={populatedState()}
          connectedKeys={new Set()}
          hrefFor={() => '/app'}
          install={{ ready: true, canWrite: true, pendingKey: null, onInstall: () => {} }}
          emptyTitle="Nothing here yet"
          emptyDescription="Browse the catalogue."
        />
      </NextIntlClientProvider>,
    );
    expect(enHtml).toContain('高德地图 (Amap)');

    const zhHtml = renderToStaticMarkup(
      <NextIntlClientProvider locale="zh" timeZone="UTC" messages={en}>
        <ConnectorBrowse
          state={populatedState()}
          connectedKeys={new Set()}
          hrefFor={() => '/app'}
          install={{ ready: true, canWrite: true, pendingKey: null, onInstall: () => {} }}
          emptyTitle="Nothing here yet"
          emptyDescription="Browse the catalogue."
        />
      </NextIntlClientProvider>,
    );
    expect(zhHtml).toContain('高德地图');
    expect(zhHtml).not.toContain('高德地图 (Amap)');
  });
});

describe('ConnectorBrowse sourceTrust and managed plaza policy gate', () => {
  const officialEntry: DiscoverConnector = {
    id: 'cn_amap',
    kind: 'mcp',
    slug: 'amap',
    name: 'Amap',
    displayNameZh: '高德地图',
    displayNameEn: 'Amap',
    sourceTrust: 'official_direct',
    description: null,
    url: null,
    icon: null,
    domain: 'amap.com',
    categories: ['china-ecosystem'],
    feeds: ['kortix'],
    popularity: null,
  };

  const plazaEntry: DiscoverConnector = {
    id: 'cn_bailian_search',
    kind: 'mcp',
    slug: 'bailian-web-search',
    name: 'Aliyun Bailian Web Search',
    displayNameZh: '阿里云百炼 · 联网搜索',
    displayNameEn: 'Aliyun Bailian Web Search',
    sourceTrust: 'managed_plaza',
    plazaGroup: 'aliyun-bailian',
    description: null,
    url: null,
    icon: null,
    domain: 'bailian.console.aliyun.com',
    categories: ['china-ecosystem'],
    feeds: ['kortix'],
    popularity: null,
  };

  const stateWithBoth = (): CatalogState => ({
    entries: [catalogEntryFromDiscover(officialEntry), catalogEntryFromDiscover(plazaEntry)],
    total: 2,
    activeQuery: '',
    sections: [],
    isLoading: false,
    isRefreshing: false,
    isError: false,
    error: null,
    hasMore: false,
    isLoadingMore: false,
    loadMore: () => {},
    refetch: () => {},
  });

  test('renders SourceTrustBadge on CN cards and disables managed_plaza cards when workspace policy blocks them', () => {
    const allowedHtml = renderToStaticMarkup(
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
        <ConnectorBrowse
          state={stateWithBoth()}
          connectedKeys={new Set()}
          hrefFor={() => '/app'}
          install={{ ready: true, canWrite: true, pendingKey: null, onInstall: () => {} }}
          emptyTitle="Nothing here yet"
          emptyDescription="Browse the catalogue."
        />
      </NextIntlClientProvider>,
    );
    expect(allowedHtml).toContain('Official Direct');
    expect(allowedHtml).toContain('Managed Plaza');
    expect(allowedHtml).not.toContain('Disabled by workspace policy');

    const blockedHtml = renderToStaticMarkup(
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
        <ConnectorBrowse
          state={stateWithBoth()}
          connectedKeys={new Set()}
          hrefFor={() => '/app'}
          install={{ ready: true, canWrite: true, pendingKey: null, onInstall: () => {} }}
          emptyTitle="Nothing here yet"
          emptyDescription="Browse the catalogue."
          allowManagedPlazaConnectors={false}
        />
      </NextIntlClientProvider>,
    );
    expect(blockedHtml).toContain('Disabled by workspace policy');
    expect(blockedHtml).toContain('Install 高德地图 (Amap)');
    expect(blockedHtml).not.toContain('Install 阿里云百炼 · 联网搜索 (Aliyun Bailian Web Search)');
  });
});
