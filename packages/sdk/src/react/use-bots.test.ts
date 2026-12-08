import { beforeEach, describe, expect, mock, test } from 'bun:test';

// Same harness as `./use-project-memory.test.ts`: `useQuery`/`useMutation`
// return their config so the wiring is asserted without a render tree.
let invalidated: unknown[][] = [];
let prefetched: { queryKey: readonly unknown[]; queryFn: () => unknown }[] = [];
let cached: { key: unknown[]; data: unknown }[] = [];
// A small cache, so optimistic patches and their rollback are asserted on data.
let store = new Map<string, { key: readonly unknown[]; data: unknown }>();
const id = (key: readonly unknown[]) => JSON.stringify(key);
const under = (key: readonly unknown[], prefix: readonly unknown[]) => prefix.every((segment, i) => key[i] === segment);
const apply = (previous: unknown, next: unknown) => (typeof next === 'function' ? (next as (p: unknown) => unknown)(previous) : next);
// One client, as a provider gives every hook in a tree.
const client = {
  invalidateQueries: (opts: { queryKey: unknown[] }) => {
    invalidated.push(opts.queryKey);
    return new Promise(() => {}); // a refetch that never ends: a write must not wait on it
  },
  cancelQueries: async () => {},
  prefetchQuery: async (opts: { queryKey: readonly unknown[]; queryFn: () => unknown }) => {
    prefetched.push(opts);
  },
  getQueryData: (key: unknown[]) => store.get(id(key))?.data,
  getQueriesData: (opts: { queryKey: unknown[] }) =>
    [...store.values()].filter((e) => under(e.key, opts.queryKey)).map((e) => [e.key, e.data]),
  setQueryData: (key: unknown[], next: unknown) => {
    const data = apply(store.get(id(key))?.data, next);
    cached.push({ key, data });
    store.set(id(key), { key, data });
    return data;
  },
  setQueriesData: (opts: { queryKey: unknown[] }, next: unknown) => {
    for (const e of [...store.values()].filter((entry) => under(entry.key, opts.queryKey))) {
      store.set(id(e.key), { key: e.key, data: apply(e.data, next) });
    }
  },
};
mock.module('@tanstack/react-query', () => ({
  keepPreviousData: (previous: unknown) => previous,
  useQuery: (config: Record<string, unknown>) => config,
  useMutation: (config: Record<string, unknown>) => config,
  useQueryClient: () => client,
}));
const seed = (key: readonly unknown[], data: unknown) => store.set(id(key), { key, data });
const read = (key: readonly unknown[]) => store.get(id(key))?.data;

const {
  useAddBotMemoryNote,
  useAddBotChannel,
  useAddBotMember,
  useArchiveBot,
  useBot,
  useBotChannels,
  useBotChat,
  useBotImessageHandles,
  useBotInbox,
  useBotMembers,
  useBotRuns,
  useBots,
  useCreateBot,
  useCreateBotImessagePairing,
  useRemoveBotChannel,
  useRemoveBotImessageHandle,
  useRemoveBotMember,
  useResolveBotInboxItem,
  useUnarchiveBot,
  useUpdateBot,
  usePrefetchBot,
} = await import('./use-bots');
const { qk } = await import('./query-keys');
const { configureKortix } = await import('../core/http/config');

let calls: { url: string; method: string; body: unknown }[] = [];
let response: unknown = {};
beforeEach(() => {
  invalidated = [];
  prefetched = [];
  cached = [];
  store = new Map();
  calls = [];
  response = {};
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: string } = {}) => {
    calls.push({ url: String(url), method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : undefined });
    return new Response(JSON.stringify(response), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
});

const base = 'http://test.local/workspaces/P1/bots';
const BOT = { bot_id: 'B1', project_id: 'P1', name: 'Ops' };
const startsWith = (key: readonly unknown[], prefix: readonly unknown[]) => prefix.every((segment, i) => key[i] === segment);

describe('bot query keys', () => {
  test('every bot key sits under the project scope and one bots prefix', () => {
    const prefix = qk.project.bots('P1');
    expect(startsWith(prefix, qk.project.scope('P1'))).toBe(true);
    for (const key of [
      qk.project.botLists('P1'),
      qk.project.botList('P1', true),
      qk.project.bot('P1', 'B1'),
      qk.project.botChat('P1', 'B1'),
      qk.project.botRuns('P1', 'B1'),
      qk.project.botInbox('P1', 'B1'),
      qk.project.botInbox('P1', 'B1', 'open'),
      qk.project.botChannels('P1', 'B1'),
      qk.project.botMembers('P1', 'B1'),
      qk.project.botImessageHandles('P1', 'B1'),
    ]) {
      expect(startsWith(key, prefix)).toBe(true);
    }
  });

  test('a bot entry is a leaf: invalidating it touches neither its inbox, runs, channels nor chat', () => {
    const bot = qk.project.bot('P1', 'B1');
    for (const key of [qk.project.botChat('P1', 'B1'), qk.project.botRuns('P1', 'B1'), qk.project.botInbox('P1', 'B1'), qk.project.botChannels('P1', 'B1')]) {
      expect(startsWith(key, bot)).toBe(false);
    }
    expect(startsWith(qk.project.botInbox('P1', 'B1', 'open'), qk.project.botInbox('P1', 'B1'))).toBe(true);
    expect(qk.project.botList('P1', false)).not.toEqual(qk.project.botList('P1', true) as never);
    expect(startsWith(qk.project.botList('P1', true), qk.project.botLists('P1'))).toBe(true);
  });
});

describe('bot reads', () => {
  test('each read uses its key and route', async () => {
    response = { bots: [], runs: [], items: [], channels: [] };
    const reads = [
      [useBots('P1'), qk.project.botList('P1', false), `GET ${base}`],
      [useBots('P1', { archived: true }), qk.project.botList('P1', true), `GET ${base}?archived=1`],
      [useBot('P1', 'B1'), qk.project.bot('P1', 'B1'), `GET ${base}/B1`],
      [useBotRuns('P1', 'B1'), qk.project.botRuns('P1', 'B1'), `GET ${base}/B1/runs`],
      [useBotInbox('P1', 'B1'), qk.project.botInbox('P1', 'B1'), `GET ${base}/B1/inbox`],
      [useBotInbox('P1', 'B1', { status: 'open' }), qk.project.botInbox('P1', 'B1', 'open'), `GET ${base}/B1/inbox?status=open`],
      [useBotChannels('P1', 'B1'), qk.project.botChannels('P1', 'B1'), `GET ${base}/B1/channels`],
    ] as const;
    for (const [query, key] of reads) {
      expect((query as any).queryKey).toEqual(key);
      expect((query as any).enabled).toBe(true);
      await (query as any).queryFn();
    }
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(reads.map((r) => r[2]));
  });

  test('useBotChat POSTs the chat route on mount and keeps the chat for the session', async () => {
    response = { bot_id: 'B1', user_id: 'u1', session_id: 'S1', generation: 2 };
    const chat = useBotChat('P1', 'B1') as any;
    expect(chat.queryKey).toEqual(qk.project.botChat('P1', 'B1'));
    expect(chat.enabled).toBe(true);
    expect((await chat.queryFn()).session_id).toBe('S1');
    expect(calls).toEqual([{ method: 'POST', url: `${base}/B1/chat`, body: {} }]);
    // A refocus must not swap the session under an open thread; a remount asks again.
    expect(chat.refetchOnWindowFocus).toBe(false);
    expect(chat.staleTime).toBe(0);
  });

  test('a read is disabled without its ids (the host passes null while kortix_bot is off) or when the caller disables it', () => {
    expect((useBots(null) as any).enabled).toBe(false);
    expect((useBots('P1', { enabled: false }) as any).enabled).toBe(false);
    expect((useBot('P1', null) as any).enabled).toBe(false);
    expect((useBotChat(null, 'B1') as any).enabled).toBe(false);
    expect((useBotChat('P1', 'B1', { enabled: false }) as any).enabled).toBe(false);
    expect((useBotRuns('P1', undefined) as any).enabled).toBe(false);
    expect((useBotInbox(undefined, 'B1') as any).enabled).toBe(false);
    expect((useBotChannels('P1', null) as any).enabled).toBe(false);
  });
});

describe('bot mutations', () => {
  test('create POSTs, stores the Bot, adds it to the active list and refreshes the lists without waiting', async () => {
    response = BOT;
    seed(qk.project.botList('P1', false), [{ bot_id: 'B0', name: 'Old' }]);
    const create = useCreateBot('P1') as any;
    const bot = await create.mutationFn({ name: 'Ops' });
    expect(create.onSuccess(bot)).toBeUndefined();
    expect(calls).toEqual([{ method: 'POST', url: base, body: { name: 'Ops' } }]);
    expect(read(qk.project.bot('P1', 'B1'))).toEqual(BOT);
    expect(read(qk.project.botList('P1', false))).toEqual([BOT, { bot_id: 'B0', name: 'Old' }]);
    expect(invalidated).toEqual([[...qk.project.botLists('P1')]]);
  });

  test('update, archive and unarchive store the returned Bot, refresh the lists, and never re-read the Bot they just got', async () => {
    response = BOT;
    const runs = [
      [useUpdateBot('P1'), { botId: 'B1', input: { name: 'Ops' } }, { method: 'PATCH', url: `${base}/B1`, body: { name: 'Ops' } }, false],
      [useArchiveBot('P1'), 'B1', { method: 'POST', url: `${base}/B1/archive`, body: {} }, true],
      [useUnarchiveBot('P1'), 'B1', { method: 'POST', url: `${base}/B1/unarchive`, body: {} }, true],
    ] as const;
    for (const [mutation, args, call, chat] of runs) {
      calls = [];
      invalidated = [];
      const bot = await (mutation as any).mutationFn(args);
      expect((mutation as any).onSuccess(bot, args)).toBeUndefined();
      expect(calls).toEqual([call]);
      expect(read(qk.project.bot('P1', 'B1'))).toEqual(BOT);
      expect(invalidated).toEqual([[...qk.project.botLists('P1')], ...(chat ? [[...qk.project.botChat('P1', 'B1')]] : [])]);
    }
  });

  test('a visibility change also refreshes the chat (member_count)', async () => {
    response = BOT;
    const update = useUpdateBot('P1') as any;
    const args = { botId: 'B1', input: { visibility: 'workspace' } };
    const bot = await update.mutationFn(args);
    update.onSuccess(bot, args);
    expect(invalidated).toEqual([[...qk.project.botLists('P1')], [...qk.project.botChat('P1', 'B1')]]);
  });

  test('update is optimistic: the Bot and its list entries show the new name at once, and a refusal puts the old one back', async () => {
    const old = { ...BOT, name: 'Ops' };
    seed(qk.project.bot('P1', 'B1'), old);
    seed(qk.project.botList('P1', false), [old, { bot_id: 'B2', name: 'Other' }]);
    const update = useUpdateBot('P1') as any;
    const args = { botId: 'B1', input: { name: 'Support' } };
    const snapshot = await update.onMutate(args);
    expect((read(qk.project.bot('P1', 'B1')) as any).name).toBe('Support');
    expect((read(qk.project.botList('P1', false)) as any[]).map((b) => b.name)).toEqual(['Support', 'Other']);
    update.onError(new Error('refused'), args, snapshot);
    expect(read(qk.project.bot('P1', 'B1'))).toEqual(old);
    expect((read(qk.project.botList('P1', false)) as any[]).map((b) => b.name)).toEqual(['Ops', 'Other']);
  });

  test('two quick edits to one Bot: an older reply or refusal, in either order, never overwrites the newer value on screen', async () => {
    seed(qk.project.bot('P1', 'B7'), { ...BOT, bot_id: 'B7', blocked_connectors: [] });
    const update = useUpdateBot('P1') as any;
    const first = { botId: 'B7', input: { blocked_connectors: ['gmail'] } };
    const second = { botId: 'B7', input: { blocked_connectors: ['gmail', 'slack'] } };
    const one = await update.onMutate(first);
    const two = await update.onMutate(second);
    const shown = () => (read(qk.project.bot('P1', 'B7')) as any).blocked_connectors;
    // The newer reply lands first, then the older one.
    update.onSuccess({ ...BOT, bot_id: 'B7', blocked_connectors: ['gmail', 'slack'] }, second, two);
    update.onSuccess({ ...BOT, bot_id: 'B7', blocked_connectors: ['gmail'] }, first, one);
    expect(shown()).toEqual(['gmail', 'slack']);
    // An older refusal does not roll the newer edit back.
    update.onError(new Error('refused'), first, one);
    expect(shown()).toEqual(['gmail', 'slack']);
    expect(invalidated).toContainEqual([...qk.project.botLists('P1')]);
  });

  test('a visibility change is not optimistic: the server derives access and member_count', async () => {
    seed(qk.project.bot('P1', 'B1'), { ...BOT, visibility: 'private' });
    const update = useUpdateBot('P1') as any;
    await update.onMutate({ botId: 'B1', input: { visibility: 'workspace' } });
    expect((read(qk.project.bot('P1', 'B1')) as any).visibility).toBe('private');
  });

  test('useBot opens with the Bot from a cached list while its own read runs', () => {
    seed(qk.project.botList('P1', false), [{ bot_id: 'B0' }, BOT]);
    expect((useBot('P1', 'B1') as any).placeholderData()).toEqual(BOT);
    expect((useBot('P1', 'B9') as any).placeholderData()).toBeUndefined();
  });

  test('resolve POSTs the answer; the item leaves the open inbox and the counts drop at once, and a refusal restores both', async () => {
    response = { item_id: 'I1', status: 'resolved' };
    const items = [{ item_id: 'I1' }, { item_id: 'I2' }];
    seed(qk.project.botInbox('P1', 'B1', 'open'), items);
    seed(qk.project.bot('P1', 'B1'), { ...BOT, open_inbox_count: 2 });
    seed(qk.project.botList('P1', false), [{ ...BOT, open_inbox_count: 2 }]);
    const resolve = useResolveBotInboxItem('P1', 'B1') as any;
    const args = { itemId: 'I1', answer: 'yes' };
    const snapshot = await resolve.onMutate(args);
    expect(read(qk.project.botInbox('P1', 'B1', 'open'))).toEqual([{ item_id: 'I2' }]);
    expect((read(qk.project.bot('P1', 'B1')) as any).open_inbox_count).toBe(1);
    expect((read(qk.project.botList('P1', false)) as any[])[0].open_inbox_count).toBe(1);
    await resolve.mutationFn(args);
    expect(calls).toEqual([{ method: 'POST', url: `${base}/B1/inbox/I1/resolve`, body: { answer: 'yes' } }]);
    resolve.onError(new Error('refused'), args, snapshot);
    expect(read(qk.project.botInbox('P1', 'B1', 'open'))).toEqual(items);
    expect((read(qk.project.bot('P1', 'B1')) as any).open_inbox_count).toBe(2);
    expect(resolve.onSettled()).toBeUndefined();
    expect(invalidated).toEqual([[...qk.project.botInbox('P1', 'B1')], [...qk.project.bot('P1', 'B1')], [...qk.project.botLists('P1')]]);
  });

  test('adding and removing a channel refresh the channels', async () => {
    response = { bot_id: 'B1', space_id: 'SP1' };
    const add = useAddBotChannel('P1', 'B1') as any;
    await add.mutationFn('SP1');
    expect(add.onSuccess()).toBeUndefined();
    const remove = useRemoveBotChannel('P1', 'B1') as any;
    await remove.mutationFn('SP1');
    expect(remove.onSuccess()).toBeUndefined();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`PUT ${base}/B1/channels/SP1`, `DELETE ${base}/B1/channels/SP1`]);
    expect(invalidated).toEqual([[...qk.project.botChannels('P1', 'B1')], [...qk.project.botChannels('P1', 'B1')]]);
  });
});

describe('bot apps and memory', () => {
  test('update sends the full blocked_connectors list', async () => {
    response = BOT;
    const update = useUpdateBot('P1') as any;
    await update.mutationFn({ botId: 'B1', input: { blocked_connectors: ['gmail'] } });
    expect(calls).toEqual([{ method: 'PATCH', url: `${base}/B1`, body: { blocked_connectors: ['gmail'] } }]);
  });

  test('"Remember this" appends to the layer key the Bot names for the scope, then refreshes memory', async () => {
    response = { page_id: 'PG1' };
    const bot = { memory_layer_keys: { bot: 'bot:B1', mine: 'bot:B1:me' } };
    const remember = useAddBotMemoryNote('P1', bot) as any;
    await remember.mutationFn({ scope: 'bot', text: 'Reports go to ops.' });
    await remember.mutationFn({ scope: 'mine', text: 'Short answers.', source_session_id: 'S1' });
    void remember.onSuccess();
    expect(calls).toEqual([
      { method: 'POST', url: 'http://test.local/workspaces/P1/memory/layers/bot:B1/notes', body: { text: 'Reports go to ops.' } },
      { method: 'POST', url: 'http://test.local/workspaces/P1/memory/layers/bot:B1:me/notes', body: { text: 'Short answers.', source_session_id: 'S1' } },
    ]);
    expect(invalidated).toContainEqual([...qk.project.memory('P1')]);
  });

  test('"Remember this" without a Bot rejects and sends nothing', async () => {
    const remember = useAddBotMemoryNote('P1', null) as any;
    await expect(remember.mutationFn({ scope: 'bot', text: 'x' })).rejects.toThrow();
    expect(calls).toEqual([]);
  });
});

describe('bot members', () => {
  test('useBotMembers reads the members list under its own key and waits for both ids', async () => {
    response = { members: [{ principal_type: 'member', principal_id: 'U2' }] };
    const query = useBotMembers('P1', 'B1') as any;
    expect(query.queryKey).toEqual([...qk.project.botMembers('P1', 'B1')]);
    expect(query.enabled).toBe(true);
    expect((await query.queryFn()).map((m: { principal_id: string }) => m.principal_id)).toEqual(['U2']);
    expect(calls).toEqual([{ method: 'GET', url: `${base}/B1/members`, body: undefined }]);
    expect((useBotMembers('P1', null) as any).enabled).toBe(false);
  });

  test('adding and removing a member refresh the Bot, its members and its chat', async () => {
    response = { principal_type: 'group', principal_id: 'G1' };
    const add = useAddBotMember('P1', 'B1') as any;
    await add.mutationFn({ principalType: 'group', principalId: 'G1' });
    expect(add.onSuccess()).toBeUndefined();
    const remove = useRemoveBotMember('P1', 'B1') as any;
    await remove.mutationFn({ principalType: 'member', principalId: 'U2' });
    expect(remove.onSuccess()).toBeUndefined();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`PUT ${base}/B1/members/group/G1`, `DELETE ${base}/B1/members/member/U2`]);
    const each = [[...qk.project.bot('P1', 'B1')], [...qk.project.botMembers('P1', 'B1')], [...qk.project.botChat('P1', 'B1')]];
    expect(invalidated).toEqual([...each, ...each]);
  });
});

describe('useBotRuns polls while background work runs', () => {
  const run = (trigger: string, status: string) => ({ run_id: `${trigger}-${status}`, trigger, status });
  const interval = (data: unknown) => {
    const config = useBotRuns('p1', 'b1') as unknown as { refetchInterval: (query: unknown) => unknown };
    return config.refetchInterval({ state: { data, error: null, status: 'success', fetchFailureCount: 0 } });
  };

  test('a running child (a task the Bot started) re-reads every 5 s, so its card updates live', () => {
    expect(interval([run('chat', 'running'), run('child', 'running')])).toBe(5_000);
  });

  test('only the chat run running, or nothing running: no live poll', () => {
    expect(interval([run('chat', 'running'), run('child', 'done')])).not.toBe(5_000);
    expect(interval([])).not.toBe(5_000);
  });

  test('live (the Bot turn is busy, so it may start a task): re-reads every 5 s with nothing running yet', () => {
    const config = useBotRuns('p1', 'b1', { live: true }) as unknown as { refetchInterval: (query: unknown) => unknown };
    expect(config.refetchInterval({ state: { data: [run('chat', 'running')], error: null, status: 'success', fetchFailureCount: 0 } })).toBe(5_000);
  });
});

describe('bot iMessage', () => {
  test('useBotImessageHandles reads the handles under its own key, waits for both ids and polls only when asked', async () => {
    response = { available: true, handles: [{ handle: '+15551230001', bot_id: 'B1' }] };
    const query = useBotImessageHandles('P1', 'B1') as any;
    expect(query.queryKey).toEqual([...qk.project.botImessageHandles('P1', 'B1')]);
    expect(query.enabled).toBe(true);
    const list = await query.queryFn();
    expect(list.available).toBe(true);
    expect(list.handles.map((h: { handle: string }) => h.handle)).toEqual(['+15551230001']);
    expect(calls).toEqual([{ method: 'GET', url: `${base}/B1/imessage/handles`, body: undefined }]);
    expect(query.refetchInterval).not.toBe(2_000);
    expect((useBotImessageHandles('P1', 'B1', { poll: true }) as any).refetchInterval).toBe(2_000);
    expect((useBotImessageHandles('P1', null) as any).enabled).toBe(false);
    expect((useBotImessageHandles('P1', 'B1', { enabled: false }) as any).enabled).toBe(false);
  });

  test('the handles key is its own leaf: invalidating the Bot leaves it alone', () => {
    const startsWithBot = startsWith(qk.project.botImessageHandles('P1', 'B1'), qk.project.bot('P1', 'B1'));
    expect(startsWithBot).toBe(false);
  });

  test('pairing POSTs and invalidates nothing; remove DELETEs the encoded handle and refreshes the handles', async () => {
    response = { code: 'K7M2QX' };
    const pair = useCreateBotImessagePairing('P1', 'B1') as any;
    expect((await pair.mutationFn()).code).toBe('K7M2QX');
    await pair.onSuccess?.();
    expect(invalidated).toEqual([]);
    const list = { available: true, handles: [{ handle: '+15551230001' }, { handle: 'a@b.c' }] };
    seed(qk.project.botImessageHandles('P1', 'B1'), list);
    const remove = useRemoveBotImessageHandle('P1', 'B1') as any;
    const snapshot = await remove.onMutate('+15551230001');
    expect((read(qk.project.botImessageHandles('P1', 'B1')) as any).handles).toEqual([{ handle: 'a@b.c' }]);
    await remove.mutationFn('+15551230001');
    remove.onError(new Error('refused'), '+15551230001', snapshot);
    expect(read(qk.project.botImessageHandles('P1', 'B1'))).toEqual(list);
    expect(remove.onSettled()).toBeUndefined();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `POST ${base}/B1/imessage/pairing`,
      `DELETE ${base}/B1/imessage/handles/%2B15551230001`,
    ]);
    expect(invalidated).toEqual([[...qk.project.botImessageHandles('P1', 'B1')]]);
  });
});

describe('usePrefetchBot (intent to open a Bot)', () => {
  test('reads the Bot and never opens its chat (the chat route is a POST that creates one)', async () => {
    response = BOT;
    usePrefetchBot('P1')('B1');
    expect(prefetched.map((p) => p.queryKey)).toEqual([qk.project.bot('P1', 'B1')]);
    await prefetched[0]!.queryFn();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`GET ${base}/B1`]);
  });

  test('with the chat cached, also starts the chat session open read', () => {
    seed(qk.project.botChat('P1', 'B2'), { bot_id: 'B2', session_id: 'S9' });
    usePrefetchBot('P1')('B2');
    const keys = prefetched.map((p) => p.queryKey);
    expect(keys).toContainEqual(qk.project.bot('P1', 'B2'));
    expect(keys).toContainEqual(qk.project.session('P1', 'S9'));
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  test('settings and inbox reads only when asked', () => {
    usePrefetchBot('P1')('B1', { members: true, channels: true, inbox: true });
    const keys = prefetched.map((p) => p.queryKey);
    expect(keys).toContainEqual(qk.project.botMembers('P1', 'B1'));
    expect(keys).toContainEqual(qk.project.botChannels('P1', 'B1'));
    expect(keys).toContainEqual(qk.project.botInbox('P1', 'B1', 'open'));
  });

  test('returns one function per project, so a host can key a memo on it', () => {
    expect(usePrefetchBot('P1')).toBe(usePrefetchBot('P1'));
    expect(usePrefetchBot('P1')).not.toBe(usePrefetchBot('P2'));
  });

  test('without a project id it does nothing', () => {
    usePrefetchBot(null)('B1');
    expect(prefetched).toEqual([]);
  });
});
