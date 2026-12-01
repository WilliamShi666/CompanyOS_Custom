import { describe, expect, test } from 'bun:test';
import { UnsafeEgressError } from '@kortix/shared/ssrf-guard';
import { YUQUE_TOOLS, resolveYuqueBase } from './yuque';
import { CnUpstreamAuthError, type CnToolContext } from './tool';

function ctx(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
  headers: Record<string, string> = {},
): CnToolContext {
  return {
    token: 'yq-synthetic-token',
    signal: AbortSignal.timeout(5000),
    headers: new Headers(headers),
    fetchImpl: async (url, init) => handler(url, init),
  };
}

describe('P2-T5: Yuque enterprise namespace allowlist & MCP suite', () => {
  test('allows *.yuque.com over HTTPS and blocks disguised or non-yuque domains', () => {
    expect(resolveYuqueBase(new Headers())).toEqual({
      host: 'www.yuque.com',
      baseUrl: 'https://www.yuque.com/api/v2',
    });
    expect(resolveYuqueBase(new Headers({ 'X-Kortix-Yuque-Namespace': 'team' }))).toEqual({
      host: 'team.yuque.com',
      baseUrl: 'https://team.yuque.com/api/v2',
    });
    expect(resolveYuqueBase(new Headers({ 'X-Kortix-Yuque-Namespace': 'team.yuque.com' }))).toEqual({
      host: 'team.yuque.com',
      baseUrl: 'https://team.yuque.com/api/v2',
    });
    expect(
      resolveYuqueBase(new Headers({ 'X-Kortix-Yuque-Base-Url': 'https://team.yuque.com/api/v2' })),
    ).toEqual({
      host: 'team.yuque.com',
      baseUrl: 'https://team.yuque.com/api/v2',
    });

    expect(() =>
      resolveYuqueBase(new Headers({ 'X-Kortix-Yuque-Base-Url': 'https://yuque.com.evil.example/api/v2' })),
    ).toThrow(UnsafeEgressError);
    expect(() =>
      resolveYuqueBase(new Headers({ 'X-Kortix-Yuque-Namespace': 'yuque.com.evil.example' })),
    ).toThrow(UnsafeEgressError);
    expect(() =>
      resolveYuqueBase(new Headers({ 'X-Kortix-Yuque-Base-Url': 'http://team.yuque.com/api/v2' })),
    ).toThrow(UnsafeEgressError);
  });

  test('exposes 8 read/write/destructive tools and forwards X-Auth-Token cleanly', async () => {
    expect(YUQUE_TOOLS.length).toBeGreaterThanOrEqual(8);
    const byName = new Map(YUQUE_TOOLS.map((t) => [t.name, t]));
    expect(byName.get('docs_list')?.annotations.readOnlyHint).toBe(true);
    expect(byName.get('docs_create')?.annotations.readOnlyHint).toBe(false);
    expect(byName.get('docs_delete')?.annotations.destructiveHint).toBe(true);

    const seen: Array<{ url: string; method: string; token: string | null }> = [];
    const docsList = byName.get('docs_list')!;
    const result = (await docsList.run(
      { namespace: 'team/handbook' },
      ctx(
        async (url, init) => {
          seen.push({
            url,
            method: init.method ?? 'GET',
            token: new Headers(init.headers).get('X-Auth-Token'),
          });
          return Response.json({
            data: [{ id: 101, slug: 'intro', title: 'Intro', created_at: '2026-11-01T00:00:00Z' }],
          });
        },
        { 'X-Kortix-Yuque-Namespace': 'team.yuque.com' },
      ),
    )) as { items: Array<{ id: string }> };

    expect(seen).toEqual([
      {
        url: 'https://team.yuque.com/api/v2/repos/team/handbook/docs?limit=50',
        method: 'GET',
        token: 'yq-synthetic-token',
      },
    ]);
    expect(result.items[0]?.id).toBe('101');

    const profile = byName.get('user_get_profile')!;
    await expect(
      profile.run(
        {},
        ctx(async () => new Response(JSON.stringify({ message: 'Unauthorized' }), { status: 401 })),
      ),
    ).rejects.toBeInstanceOf(CnUpstreamAuthError);
  });
});
