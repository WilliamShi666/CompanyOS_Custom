'use client';

import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { ApiError } from '../core/http/api-client';
import {
  addBotChannel,
  addBotMember,
  archiveBot,
  createBot,
  createBotImessagePairing,
  getBot,
  listBotChannels,
  listBotImessageHandles,
  listBotInbox,
  listBotMembers,
  listBotRuns,
  listBots,
  openBotChat,
  removeBotChannel,
  removeBotImessageHandle,
  removeBotMember,
  resolveBotInboxItem,
  unarchiveBot,
  updateBot,
  type Bot,
  type BotCreateInput,
  type BotImessageHandleList,
  type BotInboxItem,
  type BotInboxStatus,
  type BotMemberPrincipalType,
  type BotUpdateInput,
} from '../core/rest/projects-client';
import { addWorkspaceMemoryNote } from '../core/rest/projects-client/memory';
import { prefetchSessionOpen } from './prefetch-session-open';
import { contract } from './query-contracts';
import { qk } from './query-keys';

// Every hook takes `null` ids while the project's `kortix_bot` flag is off: nothing loads.
type Id = string | null | undefined;
type ReadOptions = { enabled?: boolean };

const inventory = contract('inventory');
const on = (options: ReadOptions | undefined, ...ids: Id[]) => options?.enabled !== false && ids.every((id) => !!id);
/** A missing or forbidden Bot does not appear on a retry. */
const retryUnlessRefused = (count: number, error: unknown) =>
  !(error instanceof ApiError && (error.status === 403 || error.status === 404)) && count < 2;

// These writes send `showErrors: false`: the caller shows the refusal (`bot_forbidden`, `bot_invalid`).
// A hook-level `onError` keeps the QueryClient's default mutation `onError` from adding a generic toast.
const callerShowsError = () => {};

/** Every cached copy of one Bot: its own entry and its row in each list. */
function botCopies(queryClient: QueryClient, projectId: string, botId: string) {
  return [
    [qk.project.bot(projectId, botId), queryClient.getQueryData<Bot>(qk.project.bot(projectId, botId))] as const,
    ...queryClient.getQueriesData<Bot[]>({ queryKey: qk.project.botLists(projectId) }),
  ];
}

/** Cache entries as they were before an optimistic write. */
type Snapshot = (readonly [readonly unknown[], unknown])[];

/** Patch every cached copy of one Bot; returns what was there, for `restore`. */
function patchBot(queryClient: QueryClient, projectId: string, botId: string, patch: (bot: Bot) => Bot): Snapshot {
  const before = botCopies(queryClient, projectId, botId);
  queryClient.setQueryData<Bot>(qk.project.bot(projectId, botId), (bot) => (bot ? patch(bot) : bot));
  queryClient.setQueriesData<Bot[]>({ queryKey: qk.project.botLists(projectId) }, (list) =>
    list?.map((bot) => (bot.bot_id === botId ? patch(bot) : bot)),
  );
  return before;
}

/** Put back cache entries a snapshot holds (an optimistic write the server refused). */
function restore(queryClient: QueryClient, snapshot: Snapshot | undefined) {
  for (const [key, data] of snapshot ?? []) queryClient.setQueryData(key, data);
}

/** A list read that runs in the background: a write's pending state never waits for it. */
const refresh = (queryClient: QueryClient, ...keys: (readonly unknown[])[]) => {
  for (const queryKey of keys) void queryClient.invalidateQueries({ queryKey });
};

/** The Bots the caller can use (`GET /projects/:id/bots`). `archived: true` adds the archived ones the caller can configure. */
export function useBots(projectId: Id, options?: ReadOptions & { archived?: boolean }) {
  const archived = options?.archived === true;
  return useQuery({
    queryKey: qk.project.botList(projectId ?? '', archived),
    queryFn: () => listBots(projectId as string, { archived }),
    enabled: on(options, projectId),
    ...inventory,
  });
}

/** One Bot. The error is an `ApiError`: 404 `bot_not_found`, 403 `bot_forbidden`; neither is retried. */
export function useBot(projectId: Id, botId: Id, options?: ReadOptions) {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: qk.project.bot(projectId ?? '', botId ?? ''),
    queryFn: () => getBot(projectId as string, botId as string),
    enabled: on(options, projectId, botId),
    ...inventory,
    retry: retryUnlessRefused,
    // Opened from a list or the sidebar, the Bot shows at once; its own read replaces it.
    placeholderData: () =>
      queryClient
        .getQueriesData<Bot[]>({ queryKey: qk.project.botLists(projectId ?? '') })
        .flatMap(([, list]) => list ?? [])
        .find((bot) => bot.bot_id === botId),
  });
}

/**
 * The Bot's one chat, shared by everyone who uses it: `POST …/bots/:botId/chat`
 * on mount, which gets or creates it. Pass `data.session_id` to `useSession`. Each new
 * mount asks again, so a session the API replaced (`generation` + 1) is
 * picked up; a window refocus does not, so an open thread never switches
 * sessions under the reader.
 */
export function useBotChat(projectId: Id, botId: Id, options?: ReadOptions) {
  return useQuery({
    queryKey: qk.project.botChat(projectId ?? '', botId ?? ''),
    queryFn: () => openBotChat(projectId as string, botId as string),
    enabled: on(options, projectId, botId),
    ...inventory,
    staleTime: 0,
    refetchOnWindowFocus: false,
    retry: retryUnlessRefused,
  });
}

/**
 * Start a Bot's reads on intent to open it (hover or focus on its row), so
 * the page paints from cache. Returns `(botId, also?) => void`. It reads the
 * Bot, and when the Bot's chat is cached, starts that chat session's open
 * read (`prefetchSessionOpen`). It never opens the chat: that route is a POST
 * that gets or creates one. `also` adds the reads one surface needs before it
 * opens: `members` and `channels` (settings), `inbox` (the open inbox). Each
 * read is skipped while its cache is fresh and never rejects.
 */
export function usePrefetchBot(projectId: Id): PrefetchBot {
  const queryClient = useQueryClient();
  // One function per client and project: a host can key a memo or an effect on it.
  let byProject = prefetchers.get(queryClient);
  if (!byProject) prefetchers.set(queryClient, (byProject = new Map()));
  const key = projectId ?? '';
  let prefetch = byProject.get(key);
  if (!prefetch) byProject.set(key, (prefetch = makePrefetchBot(queryClient, projectId)));
  return prefetch;
}

type PrefetchBot = (botId: string, also?: { members?: boolean; channels?: boolean; inbox?: boolean }) => void;
const prefetchers = new WeakMap<QueryClient, Map<string, PrefetchBot>>();

function makePrefetchBot(queryClient: QueryClient, projectId: Id): PrefetchBot {
  return (botId, also) => {
    if (!projectId || !botId) return;
    const staleTime = inventory.staleTime;
    void queryClient.prefetchQuery({ queryKey: qk.project.bot(projectId, botId), queryFn: () => getBot(projectId, botId), staleTime });
    const chat = queryClient.getQueryData<{ session_id?: string }>(qk.project.botChat(projectId, botId));
    if (chat?.session_id) void prefetchSessionOpen(queryClient, projectId, chat.session_id);
    if (also?.members) {
      void queryClient.prefetchQuery({ queryKey: qk.project.botMembers(projectId, botId), queryFn: () => listBotMembers(projectId, botId), staleTime });
    }
    if (also?.channels) {
      void queryClient.prefetchQuery({ queryKey: qk.project.botChannels(projectId, botId), queryFn: () => listBotChannels(projectId, botId), staleTime });
    }
    if (also?.inbox) {
      void queryClient.prefetchQuery({
        queryKey: qk.project.botInbox(projectId, botId, 'open'),
        queryFn: () => listBotInbox(projectId, botId, { status: 'open' }),
        staleTime,
      });
    }
  };
}

/**
 * One Bot's runs: the caller's own and channel runs, or all of them for a person who can configure it.
 * `live`: the host knows the Bot is mid-turn and may start a task, so the list re-reads every 5 s
 * even before one runs.
 */
export function useBotRuns(projectId: Id, botId: Id, options?: ReadOptions & { live?: boolean }) {
  const live = options?.live === true;
  return useQuery({
    queryKey: qk.project.botRuns(projectId ?? '', botId ?? ''),
    queryFn: () => listBotRuns(projectId as string, botId as string),
    enabled: on(options, projectId, botId),
    ...inventory,
    // While the Bot's turn is busy (`live`), or a task it started runs (a run
    // other than the chat), the list re-reads every 5 s, so a new task, its
    // steps, status and time move on screen; otherwise the inventory
    // contract's error self-heal applies.
    refetchInterval: (query) =>
      live || (query.state.data ?? []).some((run) => run.trigger !== 'chat' && run.status === 'running')
        ? BOT_RUNS_LIVE_MS
        : (inventory.refetchInterval as (q: typeof query) => number | false)(query),
  });
}

/** How often a Bot's runs re-read while one of its tasks runs (`useBotRuns`). */
const BOT_RUNS_LIVE_MS = 5_000;

/** One Bot's inbox items the caller can see; `status` keeps only `open` or `resolved` ones. */
export function useBotInbox(projectId: Id, botId: Id, options?: ReadOptions & { status?: BotInboxStatus }) {
  const status = options?.status;
  return useQuery({
    queryKey: qk.project.botInbox(projectId ?? '', botId ?? '', status),
    queryFn: () => listBotInbox(projectId as string, botId as string, status ? { status } : undefined),
    enabled: on(options, projectId, botId),
    ...inventory,
  });
}

/** The Channels one Bot is a member of. */
export function useBotChannels(projectId: Id, botId: Id, options?: ReadOptions) {
  return useQuery({
    queryKey: qk.project.botChannels(projectId ?? '', botId ?? ''),
    queryFn: () => listBotChannels(projectId as string, botId as string),
    enabled: on(options, projectId, botId),
    ...inventory,
  });
}

/**
 * After a Bot write: the Bot the server returned into its entry and its list
 * rows, then the lists read again in the background. `refetchChat`: the chat
 * too, for a write that changes who is in it (`visibility` → `member_count`)
 * or whether it opens (archive, unarchive). Returns nothing, so the write's
 * pending state ends with the server's answer, not with the refetches.
 */
function useBotWritten(projectId: string) {
  const queryClient = useQueryClient();
  return (bot: Bot, refetchChat = false): void => {
    patchBot(queryClient, projectId, bot.bot_id, () => bot);
    queryClient.setQueryData(qk.project.bot(projectId, bot.bot_id), bot);
    refresh(queryClient, qk.project.botLists(projectId), ...(refetchChat ? [qk.project.botChat(projectId, bot.bot_id)] : []));
  };
}

/** Create a Bot; the caller owns it. Resolves the new Bot. */
export function useCreateBot(projectId: string) {
  const queryClient = useQueryClient();
  const written = useBotWritten(projectId);
  return useMutation({
    mutationFn: (input: BotCreateInput) => createBot(projectId, input),
    onError: callerShowsError,
    onSuccess: (bot: Bot) => {
      // The new Bot heads the active list at once (newest first).
      queryClient.setQueryData<Bot[]>(qk.project.botList(projectId, false), (list) => (list ? [bot, ...list.filter((b) => b.bot_id !== bot.bot_id)] : list));
      written(bot);
    },
  });
}

/**
 * Change a Bot: `{ botId, input }`. Optimistic: every cached copy of the Bot
 * shows the change at once, and a refusal puts the old values back.
 * `visibility` needs `access.share`; the server derives `access` and
 * `member_count` from it, so that change waits for the answer and also
 * refreshes the chat.
 */
export function useUpdateBot(projectId: string) {
  const queryClient = useQueryClient();
  const written = useBotWritten(projectId);
  return useMutation<Bot, unknown, { botId: string; input: BotUpdateInput }, { snapshot?: Snapshot; seq: number }>({
    mutationFn: (args) => updateBot(projectId, args.botId, args.input),
    onMutate: async (args) => {
      const seq = nextEdit(projectId, args.botId);
      const { visibility: _derived, ...input } = args.input;
      if (Object.keys(input).length === 0) return { seq };
      await queryClient.cancelQueries({ queryKey: qk.project.bot(projectId, args.botId) });
      return { seq, snapshot: patchBot(queryClient, projectId, args.botId, (bot) => ({ ...bot, ...input }) as Bot) };
    },
    // Only the latest edit to a Bot writes its answer. An older reply or
    // refusal would overwrite the newer value on screen, so it reads the Bot
    // again instead, and the latest edit's answer settles it.
    onError: (_error, args, context) => {
      if (context && isLatestEdit(projectId, args.botId, context.seq)) restore(queryClient, context.snapshot);
      else refresh(queryClient, qk.project.botLists(projectId));
    },
    onSuccess: (bot, args, context) => {
      if (!context || isLatestEdit(projectId, args.botId, context.seq)) written(bot, args.input.visibility !== undefined);
      else refresh(queryClient, qk.project.botLists(projectId));
    },
  });
}

/** The order of edits to each Bot in this page, so an older answer never overwrites a newer edit. */
const editSeq = new Map<string, number>();
const nextEdit = (projectId: string, botId: string) => {
  const seq = (editSeq.get(`${projectId}:${botId}`) ?? 0) + 1;
  editSeq.set(`${projectId}:${botId}`, seq);
  return seq;
};
const isLatestEdit = (projectId: string, botId: string, seq: number) => editSeq.get(`${projectId}:${botId}`) === seq;

/** Archive a Bot by id. */
export function useArchiveBot(projectId: string) {
  const written = useBotWritten(projectId);
  return useMutation({
    mutationFn: (botId: string) => archiveBot(projectId, botId),
    onError: callerShowsError,
    onSuccess: (bot: Bot) => written(bot, true),
  });
}

/** Unarchive a Bot by id. */
export function useUnarchiveBot(projectId: string) {
  const written = useBotWritten(projectId);
  return useMutation({
    mutationFn: (botId: string) => unarchiveBot(projectId, botId),
    onError: callerShowsError,
    onSuccess: (bot: Bot) => written(bot, true),
  });
}

/**
 * Answer one inbox item: `{ itemId, answer? }`. The answer goes to the session
 * that raised it. Optimistic: the item leaves the open inbox and the Bot's
 * open count drops at once; a refusal puts both back. Then the inbox, the Bot
 * and the lists read again in the background.
 */
export function useResolveBotInboxItem(projectId: string, botId: string) {
  const queryClient = useQueryClient();
  const openInbox = qk.project.botInbox(projectId, botId, 'open');
  return useMutation<BotInboxItem, unknown, { itemId: string; answer?: string }, Snapshot>({
    mutationFn: (args) =>
      resolveBotInboxItem(projectId, botId, args.itemId, args.answer === undefined ? {} : { answer: args.answer }),
    onMutate: async (args) => {
      await queryClient.cancelQueries({ queryKey: qk.project.botInbox(projectId, botId) });
      const inbox: Snapshot[number] = [openInbox, queryClient.getQueryData<BotInboxItem[]>(openInbox)];
      queryClient.setQueryData<BotInboxItem[]>(openInbox, (items) => items?.filter((item) => item.item_id !== args.itemId));
      const bots = patchBot(queryClient, projectId, botId, (bot) => ({ ...bot, open_inbox_count: Math.max(0, bot.open_inbox_count - 1) }));
      return [inbox, ...bots];
    },
    onError: (_error, _args, snapshot) => restore(queryClient, snapshot),
    onSettled: (): void =>
      refresh(queryClient, qk.project.botInbox(projectId, botId), qk.project.bot(projectId, botId), qk.project.botLists(projectId)),
  });
}

/**
 * "Remember this" for a Bot: append one sentence to the Bot's memory.
 * `scope: 'bot'` writes the Bot-wide memory (needs `access.configure`, else
 * an `ApiError` 403 `forbidden`); `scope: 'mine'` writes the caller's private
 * memory with the Bot. Pass the `Bot` (its `memory_layer_keys`); with none,
 * the mutation rejects and sends nothing. Refreshes every memory read.
 */
export function useAddBotMemoryNote(projectId: string, bot: Pick<Bot, 'memory_layer_keys'> | null | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { scope: 'bot' | 'mine'; text: string; source_session_id?: string }) => {
      const key = bot?.memory_layer_keys?.[input.scope];
      if (!key) return Promise.reject(new Error('This Bot has no memory to write.'));
      const { scope: _scope, ...note } = input;
      return addWorkspaceMemoryNote(projectId, key, note);
    },
    onError: callerShowsError,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: qk.project.memory(projectId) }),
  });
}

/** Add the Bot to a Channel by space id. The caller must be a member of the Channel. */
export function useAddBotChannel(projectId: string, botId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (spaceId: string) => addBotChannel(projectId, botId, spaceId),
    onError: callerShowsError,
    onSuccess: (): void => refresh(queryClient, qk.project.botChannels(projectId, botId)),
  });
}

/** Remove the Bot from a Channel by space id. */
export function useRemoveBotChannel(projectId: string, botId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (spaceId: string) => removeBotChannel(projectId, botId, spaceId),
    onError: callerShowsError,
    onSuccess: (): void => refresh(queryClient, qk.project.botChannels(projectId, botId)),
  });
}

/** The people and groups one Bot is shared with (`access.use` or `access.share`). */
export function useBotMembers(projectId: Id, botId: Id, options?: ReadOptions) {
  return useQuery({
    queryKey: qk.project.botMembers(projectId ?? '', botId ?? ''),
    queryFn: () => listBotMembers(projectId as string, botId as string),
    enabled: on(options, projectId, botId),
    ...inventory,
    retry: retryUnlessRefused,
  });
}

/** After a member write: the Bot (its `access`), its members and its chat (`member_count`) read again, in the background. */
function useBotMembersWritten(projectId: string, botId: string) {
  const queryClient = useQueryClient();
  return (): void => refresh(queryClient, qk.project.bot(projectId, botId), qk.project.botMembers(projectId, botId), qk.project.botChat(projectId, botId));
}

/**
 * Share the Bot with a person or a group: `{ principalType, principalId }`.
 * Needs `access.share`. The caller shows the refusal (400 `bot_invalid`, 403 `bot_forbidden`).
 */
export function useAddBotMember(projectId: string, botId: string) {
  const written = useBotMembersWritten(projectId, botId);
  return useMutation({
    mutationFn: (args: { principalType: BotMemberPrincipalType; principalId: string }) =>
      addBotMember(projectId, botId, args.principalType, args.principalId),
    onError: callerShowsError,
    onSuccess: () => written(),
  });
}

/** Stop sharing the Bot with a person or a group: `{ principalType, principalId }`. A person may remove themselves. */
export function useRemoveBotMember(projectId: string, botId: string) {
  const written = useBotMembersWritten(projectId, botId);
  return useMutation({
    mutationFn: (args: { principalType: BotMemberPrincipalType; principalId: string }) =>
      removeBotMember(projectId, botId, args.principalType, args.principalId),
    onError: callerShowsError,
    onSuccess: () => written(),
  });
}

/** How often the iMessage handles re-read while the pairing pane is open (`useBotImessageHandles` with `poll`). */
const IMESSAGE_POLL_MS = 2_000;

/**
 * The caller's phone numbers and emails paired with one Bot, and whether the
 * server offers iMessage (`available`: false when it has no iMessage
 * provider). `poll: true` re-reads every 2 s, so a phone that texts its
 * pairing code appears without a reload. The error is an `ApiError`: 403
 * `feature_disabled` when `kortix_bot` is off; refusals are not retried.
 */
export function useBotImessageHandles(projectId: Id, botId: Id, options?: ReadOptions & { poll?: boolean }) {
  return useQuery({
    queryKey: qk.project.botImessageHandles(projectId ?? '', botId ?? ''),
    queryFn: () => listBotImessageHandles(projectId as string, botId as string),
    enabled: on(options, projectId, botId),
    ...inventory,
    retry: retryUnlessRefused,
    ...(options?.poll ? { refetchInterval: IMESSAGE_POLL_MS } : {}),
  });
}

/**
 * Issue a pairing code for the caller and the Bot. Resolves the
 * `BotImessagePairing` (code, expiry, `sms_url`, `qr_url`). Changes no cached
 * read: the handle appears only after the phone texts the code.
 */
export function useCreateBotImessagePairing(projectId: string, botId: string) {
  return useMutation({
    mutationFn: () => createBotImessagePairing(projectId, botId),
    onError: callerShowsError,
  });
}

/**
 * Disconnect a phone number or email from the Bot, by handle. Optimistic: the
 * handle leaves the list at once (the pane's poll is cancelled first, so it
 * cannot bring it back), and a refusal puts it back. Then the handles read again.
 */
export function useRemoveBotImessageHandle(projectId: string, botId: string) {
  const queryClient = useQueryClient();
  const key = qk.project.botImessageHandles(projectId, botId);
  return useMutation<void, unknown, string, Snapshot>({
    mutationFn: (handle) => removeBotImessageHandle(projectId, botId, handle),
    onMutate: async (handle) => {
      await queryClient.cancelQueries({ queryKey: key });
      const before: Snapshot = [[key, queryClient.getQueryData<BotImessageHandleList>(key)]];
      queryClient.setQueryData<BotImessageHandleList>(key, (list) => (list ? { ...list, handles: list.handles.filter((h) => h.handle !== handle) } : list));
      return before;
    },
    onError: (_error, _handle, snapshot) => restore(queryClient, snapshot),
    onSettled: (): void => refresh(queryClient, key),
  });
}
