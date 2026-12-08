/**
 * The budgets of `pushedChangedPathsByRef`, the path list the git proxy reads
 * to refuse a config change on a workspace served from its config volume.
 *
 * The mirror and git are stood in for and the clock is fake, so a 15 s budget
 * passes in no time: the real git path is covered by
 * push-manifest-check.test.ts and the integration push-refusal suite. Each
 * test proves the two outcomes the gate needs from a check that cannot decide:
 * the answer is null and no further work starts. The gate maps null to
 * `unreadable` (git-proxy/index.ts; the wire is covered by
 * receive-pack-gate.test.ts): a push that moves the default branch is refused,
 * any other push is forwarded.
 */
import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

const sha = (c: string) => c.repeat(40);
const ZERO = sha('0');
const MAIN_TIP = sha('d');
/** What a mirror whose fetch failed still holds for main. */
const STALE_MAIN_TIP = sha('e');

/** Every git child the check starts, by its arguments. */
let spawned: string[][] = [];
/** Every mirror fetch the check starts, by name. */
let mirrorFetches: string[] = [];
/** The object ids each `ensureStoreObjects` call fetched. */
let storeFetches: string[][] = [];
/** Runs after a git child answered: a test moves the clock here. */
let afterAnswer: (args: string[]) => void = () => {};
/** Runs when a mirror fetch starts: a test moves the clock here. */
let onMirrorFetch: (name: string, ids: readonly string[]) => void = () => {};
/** The paths a `diff-tree` child lists, by its arguments. */
let diffTreePaths: (args: string[]) => string[] = () => ['kortix.yaml'];
/** The default-branch fetch. A successful one proves the tip it fetched (`provenAt`). */
let refreshMirror: () => Promise<string> = async () => '/mirror';
/** The default tip the mirror proves, and when it was proven. */
let provenTip: string | null = MAIN_TIP;
let provenAt = 0;
/** The oldest proof each call of the proof check accepted (`undefined`: any inside the interval). */
let provenSince: Array<number | undefined> = [];
/** The quarantine path of the last check, to wait for its removal. */
let quarantinePath = '';
/** The byte count of each write to a git child's stdin, by the child's first argument. */
let stdinWrites: Array<{ child: string; bytes: number }> = [];
/** What a write to a child's stdin returns: false = full, the writer must wait for 'drain'. */
let stdinAccepts: (args: string[]) => boolean = () => true;
/** The stdin of the last child of each first argument, to emit 'drain' on. */
let stdinOf: Record<string, EventEmitter> = {};
/** Runs after each write to a child's stdin: a test waits for one here. */
let onStdinWrite: (child: string) => void = () => {};
/** A child that never answers until it is killed (its check's budget passes). */
let hangs: (args: string[]) => boolean = () => false;
/** Every child a check's abort killed, by its first argument. */
let killed: string[] = [];
/** Every child the check stopped itself (`child.kill`: its output passed a bound), by its first argument. */
let stopped: string[] = [];

function fakeSpawn(_cmd: string, args: string[], opts: { signal?: AbortSignal } = {}) {
  spawned.push(args);
  const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; stdin: EventEmitter; kill(signal?: string): boolean };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  // A killed child exits on the signal, then closes with no exit code.
  child.kill = (signal) => {
    if (closed) return false;
    stopped.push(args[0]!);
    child.emit('exit', null, signal);
    close(null);
    return true;
  };
  child.stdin = Object.assign(new EventEmitter(), {
    destroyed: false,
    write(chunk: Uint8Array) {
      stdinWrites.push({ child: args[0]!, bytes: chunk.length });
      onStdinWrite(args[0]!);
      return stdinAccepts(args);
    },
    end() {},
  });
  stdinOf[args[0]!] = child.stdin;
  if (args[0] === 'init') {
    quarantinePath = args.at(-1)!;
    mkdirSync(join(quarantinePath, 'objects', 'info'), { recursive: true });
  }
  let closed = false;
  const close = (code: number | null) => {
    if (closed) return;
    closed = true;
    child.emit('close', code);
  };
  // A killed child (SIGKILL) closes with no exit code.
  opts.signal?.addEventListener('abort', () => {
    if (!closed) killed.push(args[0]!);
    close(null);
  });
  queueMicrotask(() => {
    if (opts.signal?.aborted) return close(null);
    if (hangs(args)) return;
    if (args[0] === 'diff-tree') child.stdout.emit('data', Buffer.from(diffTreePaths(args).map((path) => `${path}\0`).join('')));
    close(0);
    afterAnswer(args);
  });
  return child;
}

const realChildProcess = await import('node:child_process');
mock.module('node:child_process', () => ({ ...realChildProcess, spawn: fakeSpawn }));
mock.module('./mirror', () => ({
  refreshMirror: () => refreshMirror(),
  // The real rule: a proof counts when it is not older than the oldest the caller accepts.
  provenMirrorTip: async (_project: unknown, _ref: string, since?: number) => {
    provenSince.push(since);
    return since === undefined || provenAt >= since ? provenTip : null;
  },
  ensureStoreObjects: async (_repo: string, ids: string[]) => {
    mirrorFetches.push('ensureStoreObjects');
    storeFetches.push(ids);
    onMirrorFetch('ensureStoreObjects', ids);
  },
  ensureCommitTrees: async (_repo: string, revs: string[]) => {
    mirrorFetches.push('ensureCommitTrees');
    onMirrorFetch('ensureCommitTrees', revs);
  },
  lsTreeBlobs: () => [],
}));
const realReadCache = await import('./read-cache');
mock.module('./read-cache', () => ({ ...realReadCache, resolveRefSha: async () => STALE_MAIN_TIP }));

const { MAX_CHANGED_PATHS_PER_REF, pushedChangedPathsByRef, pushedManifestSyntaxError } = await import('./push-manifest-check');
const { servedConfigPushDenials } = await import('../../git-proxy/ref-policy');
const { logger } = await import('../../lib/logger');

const project = { projectId: 'p-budget', defaultBranch: 'main', manifestPath: 'kortix.yaml' } as never;
const MOVES_MAIN = [
  { ref: 'refs/heads/main', oldSha: sha('1'), newSha: sha('2') },
  { ref: 'refs/heads/feature', oldSha: sha('3'), newSha: sha('4') },
];
const LEAVES_MAIN = [
  { ref: 'refs/heads/feature', oldSha: sha('3'), newSha: sha('4') },
  { ref: 'refs/heads/other', oldSha: sha('5'), newSha: sha('6') },
];

/** A pack of `entries` (type 3 = blob, 7 = REF_DELTA on `base`), each declaring its real size. */
function packOf(entries: Array<{ type: number; data: Buffer; base?: string }>): Uint8Array {
  const head = Buffer.alloc(12);
  head.write('PACK', 0, 'latin1');
  head.writeUInt32BE(2, 4);
  head.writeUInt32BE(entries.length, 8);
  const parts = [head];
  for (const { type, data, base } of entries) {
    const bytes = [(type << 4) | (data.length & 0x0f)];
    for (let rest = Math.floor(data.length / 16); rest > 0; rest = Math.floor(rest / 128)) {
      bytes[bytes.length - 1]! |= 0x80;
      bytes.push(rest & 0x7f);
    }
    parts.push(Buffer.from(bytes));
    if (base) parts.push(Buffer.from(base, 'hex'));
    parts.push(deflateSync(data, { level: 9 }));
  }
  parts.push(Buffer.alloc(20));
  return new Uint8Array(Buffer.concat(parts));
}
const DELTA_BASE = sha('b');
const THIN_PACK = packOf([{ type: 3, data: Buffer.from('a new file\n') }, { type: 7, data: Buffer.from('a delta'), base: DELTA_BASE }]);
/** 16 MiB of zeros in a few KiB, then a REF_DELTA the walk must not reach. */
const BOMB_PACK = packOf([{ type: 3, data: Buffer.alloc(16 * 1024 * 1024) }, { type: 7, data: Buffer.from('a delta'), base: DELTA_BASE }]);

/** What the gate does with the answer null (git-proxy/index.ts `servedConfigPushRefusals`). */
function gateOnNull(updates: typeof MOVES_MAIN) {
  return servedConfigPushDenials(updates, { kind: 'unreadable' }, { defaultBranch: 'main' });
}

/**
 * Wait until the check removed its quarantine: every child it starts has
 * started. The removal is real file I/O, so the wait counts event-loop turns
 * (the clock is fake): 50,000 turns, about 0.2 s, for a loaded machine.
 */
async function checkSettled() {
  for (let turn = 0; turn < 50_000 && quarantinePath && existsSync(quarantinePath); turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  expect(quarantinePath && existsSync(quarantinePath)).toBeFalsy();
}

beforeEach(() => {
  jest.useFakeTimers();
  spawned = [];
  mirrorFetches = [];
  storeFetches = [];
  afterAnswer = () => {};
  onMirrorFetch = () => {};
  diffTreePaths = () => ['kortix.yaml'];
  refreshMirror = async () => {
    provenAt = Date.now();
    return '/mirror';
  };
  provenTip = MAIN_TIP;
  provenAt = 0;
  provenSince = [];
  quarantinePath = '';
  stdinWrites = [];
  stdinAccepts = () => true;
  stdinOf = {};
  onStdinWrite = () => {};
  hangs = () => false;
  killed = [];
  stopped = [];
});

afterEach(() => {
  jest.useRealTimers();
});

describe('pushedChangedPathsByRef budgets', () => {
  test('the check budget passes mid-loop: null, no further git child or mirror fetch, main-moving push refused, other forwarded', async () => {
    for (const updates of [MOVES_MAIN, LEAVES_MAIN]) {
      spawned = [];
      mirrorFetches = [];
      // The first ref's paths are listed, then the 15 s budget passes.
      let moved = false;
      afterAnswer = (args) => {
        if (args[0] !== 'diff-tree' || moved) return;
        moved = true;
        jest.advanceTimersByTime(15_000);
      };
      const answer = await pushedChangedPathsByRef(project, updates, null);
      await checkSettled();
      expect(answer).toBeNull();
      // init and the first ref's diff-tree; nothing after the budget passed.
      expect(spawned.map((args) => args[0])).toEqual(['init', 'diff-tree']);
      expect(spawned[1]!.slice(-2)).toEqual([updates[0]!.oldSha, updates[0]!.newSha]);
      // The fetches of the old tips and new trees ran before the budget, none after.
      expect(mirrorFetches).toEqual(['ensureStoreObjects', 'ensureCommitTrees', 'ensureCommitTrees']);
    }
    expect(gateOnNull(MOVES_MAIN).map((d) => d.ref)).toEqual(['refs/heads/main', 'refs/heads/feature']);
    expect(gateOnNull(MOVES_MAIN)[0]!.reason).toContain('could not check this push of main');
    expect(gateOnNull(LEAVES_MAIN)).toEqual([]);
  });

  test('the check budget passes before the mirror fetches: none starts, and no git child after init', async () => {
    afterAnswer = (args) => {
      if (args[0] === 'init') jest.advanceTimersByTime(15_000);
    };
    const answer = await pushedChangedPathsByRef(project, MOVES_MAIN, null);
    await checkSettled();
    expect(answer).toBeNull();
    expect(spawned.map((args) => args[0])).toEqual(['init']);
    expect(mirrorFetches).toEqual([]);
  });

  test('a normal thin pack: its REF_DELTA base is pre-fetched into the mirror before index-pack', async () => {
    const answer = await pushedChangedPathsByRef(project, LEAVES_MAIN, THIN_PACK);
    await checkSettled();
    expect(answer).not.toBeNull();
    expect(storeFetches).toContainEqual([DELTA_BASE]);
    expect(spawned.map((args) => args[0]).slice(0, 2)).toEqual(['init', 'index-pack']);
  });

  test('a zlib bomb pack: no base is pre-fetched, index-pack still runs in the child, and the gate decides by the paths it lists', async () => {
    expect(BOMB_PACK.length).toBeLessThan(32 * 1024);
    for (const updates of [MOVES_MAIN, LEAVES_MAIN]) {
      spawned = [];
      storeFetches = [];
      const answer = await pushedChangedPathsByRef(project, updates, BOMB_PACK);
      await checkSettled();
      // Only the old tips are fetched by id; the walk named no base.
      expect(storeFetches).toEqual([updates.map((u) => u.oldSha)]);
      expect(spawned.map((args) => args[0]).slice(0, 2)).toEqual(['init', 'index-pack']);
      // The stand-in git lists kortix.yaml for every ref: the gate refuses it by the rule.
      expect(answer).toEqual(new Map(updates.map((u) => [u.ref, ['kortix.yaml']])));
    }
  });

  test('no proof of the default tip and the default branch unmoved: every ref is undecided (forwarded), with no git child and no mirror fetch', async () => {
    provenTip = null;
    const answer = await pushedChangedPathsByRef(project, LEAVES_MAIN, null);
    await checkSettled();
    expect(answer).toEqual(new Map(LEAVES_MAIN.map((u) => [u.ref, null])));
    expect(spawned).toEqual([]);
    expect(mirrorFetches).toEqual([]);
  });

  test("the default tip counts only with a proof newer than the start of the check's own fetch: an older proof and a failed fetch leave the other refs undecided", async () => {
    // An earlier push proved main. This check's fetch starts 1 s later, inside
    // the 60 s interval, and fails: the old mirror and no new proof.
    provenAt = Date.now();
    jest.advanceTimersByTime(1_000);
    let fetchStartedAt = 0;
    refreshMirror = async () => {
      fetchStartedAt = Date.now();
      jest.advanceTimersByTime(300);
      return '/mirror';
    };
    const answer = await pushedChangedPathsByRef(project, LEAVES_MAIN, null);
    await checkSettled();
    expect(provenSince).toEqual([fetchStartedAt]);
    expect(answer).toEqual(new Map(LEAVES_MAIN.map((u) => [u.ref, null])));
    expect(spawned).toEqual([]);
  });

  describe('no proof of the default tip: the default branch is decided by its own change, other refs are undecided', () => {
    const main = MOVES_MAIN[0]!;
    const feature = MOVES_MAIN[1]!;
    /** The diff-trees the check ran, as their last two arguments (from, to). */
    const diffs = () => spawned.filter((args) => args[0] === 'diff-tree').map((args) => args.slice(-2));

    test('the default branch changes config (the gate refuses the push): its paths, and the feature branch undecided with no git child for it', async () => {
      provenTip = null;
      const answer = await pushedChangedPathsByRef(project, MOVES_MAIN, null);
      await checkSettled();
      expect(answer).toEqual(new Map([[main.ref, ['kortix.yaml']], [feature.ref, null]]));
      // Main's own change only: nothing for the feature branch, nothing against a default tip.
      expect(diffs()).toEqual([[main.oldSha, main.newSha]]);
    });

    test('the default branch changes no config while the feature branch does (the gate forwards the push): main content only, the feature branch undecided', async () => {
      provenTip = null;
      diffTreePaths = (args) => (args.at(-1) === main.newSha ? ['notes.md'] : ['kortix.yaml']);
      const answer = await pushedChangedPathsByRef(project, MOVES_MAIN, null);
      await checkSettled();
      expect(answer).toEqual(new Map([[main.ref, ['notes.md']], [feature.ref, null]]));
      expect(diffs()).toEqual([[main.oldSha, main.newSha]]);
    });
  });

  // One test per step an abort must stop: the budget passes during the step
  // before it, and no git child or mirror fetch starts after that.
  describe('the budget passes just before a step: that step never starts', () => {
    const NEW_REF = [{ ref: 'refs/heads/feature', oldSha: ZERO, newSha: sha('4') }];

    test("during the fetch of the old tips: their trees are not fetched, and no git child starts after init", async () => {
      onMirrorFetch = (name) => {
        if (name === 'ensureStoreObjects') jest.advanceTimersByTime(15_000);
      };
      const answer = await pushedChangedPathsByRef(project, LEAVES_MAIN, null);
      await checkSettled();
      expect(answer).toBeNull();
      expect(mirrorFetches).toEqual(['ensureStoreObjects']);
      expect(spawned.map((args) => args[0])).toEqual(['init']);
    });

    test('during the pre-fetch of the pack\'s bases: index-pack never starts, and no "did not index" warning is logged', async () => {
      const warn = spyOn(logger, 'warn');
      try {
        onMirrorFetch = (name, ids) => {
          if (name === 'ensureStoreObjects' && ids.includes(DELTA_BASE)) jest.advanceTimersByTime(15_000);
        };
        const answer = await pushedChangedPathsByRef(project, LEAVES_MAIN, THIN_PACK);
        await checkSettled();
        expect(answer).toBeNull();
        // The old tips, their trees, the bases; nothing after the budget passed.
        expect(mirrorFetches).toEqual(['ensureStoreObjects', 'ensureCommitTrees', 'ensureStoreObjects']);
        expect(spawned.map((args) => args[0])).toEqual(['init']);
        expect(warn.mock.calls.map(([message]) => message)).not.toContain('[git-proxy] push check skipped: the pack did not index');
      } finally {
        warn.mockRestore();
      }
    });

    test("during a new ref's merge-base: the merge base's trees are not fetched, and no diff-tree starts", async () => {
      afterAnswer = (args) => {
        if (args[0] === 'merge-base') jest.advanceTimersByTime(15_000);
      };
      const answer = await pushedChangedPathsByRef(project, NEW_REF, null);
      await checkSettled();
      expect(answer).toBeNull();
      // The new tip's trees (a push with no pack), then nothing after the merge-base.
      expect(mirrorFetches).toEqual(['ensureCommitTrees']);
      expect(spawned.map((args) => args[0])).toEqual(['init', 'merge-base']);
    });

    test("during the fetch of the new tips' trees (a push with no pack): no git child starts after init", async () => {
      onMirrorFetch = (name) => {
        if (name === 'ensureCommitTrees') jest.advanceTimersByTime(15_000);
      };
      const answer = await pushedChangedPathsByRef(project, NEW_REF, null);
      await checkSettled();
      expect(answer).toBeNull();
      expect(mirrorFetches).toEqual(['ensureCommitTrees']);
      expect(spawned.map((args) => args[0])).toEqual(['init']);
    });
  });

  test('the default-branch fetch misses its deadline: null with no git child, main-moving push refused, other forwarded', async () => {
    refreshMirror = () => new Promise<string>(() => {});
    for (const updates of [MOVES_MAIN, LEAVES_MAIN]) {
      spawned = [];
      const pending = pushedChangedPathsByRef(project, updates, null);
      jest.advanceTimersByTime(15_000);
      expect(await pending).toBeNull();
      expect(spawned).toEqual([]);
      expect(mirrorFetches).toEqual([]);
    }
    expect(gateOnNull(MOVES_MAIN).length).toBe(2);
    expect(gateOnNull(LEAVES_MAIN)).toEqual([]);
  }, 2_000);
});

// The gate classifies every listed path on the event loop, so one diff-tree
// read takes at most MAX_CHANGED_PATHS_PER_REF of them. The real git output
// and the kill of a real child are covered in push-manifest-check.test.ts.
describe('a ref that changes more paths than the check takes (MAX_CHANGED_PATHS_PER_REF)', () => {
  const main = MOVES_MAIN[0]!;
  const feature = MOVES_MAIN[1]!;
  /** `count` distinct paths. */
  const many = (count: number) => Array.from({ length: count }, (_, i) => `notes/${i}.md`);
  /** The diff-trees the check ran, as their last two arguments (from, to). */
  const diffs = () => spawned.filter((args) => args[0] === 'diff-tree').map((args) => args.slice(-2));

  test('the default branch: the bound decides with every path, one path more cannot: null, its diff-tree stopped, no git child for the next ref, and the gate refuses the push of main', async () => {
    diffTreePaths = () => many(MAX_CHANGED_PATHS_PER_REF);
    const atBound = await pushedChangedPathsByRef(project, [main], null);
    await checkSettled();
    expect(atBound?.get(main.ref)).toEqual(many(MAX_CHANGED_PATHS_PER_REF));
    expect(stopped).toEqual([]);

    spawned = [];
    diffTreePaths = (args) => (args.at(-1) === main.newSha ? many(MAX_CHANGED_PATHS_PER_REF + 1) : ['kortix.yaml']);
    const answer = await pushedChangedPathsByRef(project, MOVES_MAIN, null);
    await checkSettled();
    expect(answer).toBeNull();
    expect(stopped).toEqual(['diff-tree']);
    expect(diffs()).toEqual([[main.oldSha, main.newSha]]);
    expect(gateOnNull(MOVES_MAIN)[0]!.reason).toContain('could not check this push of main');
  });

  test('another ref past the bound is undecided (its paths are null: the gate forwards it unchecked), its diff-tree is stopped, and the default branch is still decided', async () => {
    diffTreePaths = (args) => (args.at(-1) === main.newSha ? ['notes.md'] : many(MAX_CHANGED_PATHS_PER_REF + 1));
    const answer = await pushedChangedPathsByRef(project, MOVES_MAIN, null);
    await checkSettled();
    expect(answer).toEqual(new Map([[main.ref, ['notes.md']], [feature.ref, null]]));
    expect(stopped).toEqual(['diff-tree']);
    // No comparison with the default tip for a ref already undecided.
    expect(diffs()).toEqual([[main.oldSha, main.newSha], [feature.oldSha, feature.newSha]]);
  });

  test("another ref whose new tip differs from the default tip in more paths than the check takes is undecided too: that comparison's diff-tree is stopped", async () => {
    diffTreePaths = (args) => {
      if (args.at(-1) === main.newSha) return ['notes.md'];
      // The feature branch's own change, then its comparison with the default tip.
      return args.at(-2) === MAIN_TIP ? many(MAX_CHANGED_PATHS_PER_REF + 1) : ['kortix.yaml'];
    };
    const answer = await pushedChangedPathsByRef(project, MOVES_MAIN, null);
    await checkSettled();
    expect(answer).toEqual(new Map([[main.ref, ['notes.md']], [feature.ref, null]]));
    expect(stopped).toEqual(['diff-tree']);
    expect(diffs()).toEqual([[main.oldSha, main.newSha], [feature.oldSha, feature.newSha], [MAIN_TIP, feature.newSha]]);
  });
});

describe('the pack a check reads, held as chunks', () => {
  /** THIN_PACK cut into three chunks, the way the push gate holds a pack: never joined. */
  const cut = [5, 17];
  const THIN_CHUNKS = { chunks: [THIN_PACK.subarray(0, cut[0]), THIN_PACK.subarray(cut[0], cut[1]), THIN_PACK.subarray(cut[1])], length: THIN_PACK.length };

  /** Resolves at the first write to index-pack's stdin, or when `check` answers first (it never wrote). */
  function firstIndexPackWrite(check: Promise<unknown>): Promise<unknown> {
    const written = new Promise<void>((resolve) => {
      onStdinWrite = (child) => {
        if (child === 'index-pack') resolve();
      };
    });
    return Promise.race([written, check]);
  }

  test('reaches index-pack as the chunks it is held in: one write per chunk, none as long as the pack', async () => {
    const answer = await pushedChangedPathsByRef(project, LEAVES_MAIN, THIN_CHUNKS);
    await checkSettled();
    expect(answer).not.toBeNull();
    expect(storeFetches).toContainEqual([DELTA_BASE]);
    expect(stdinWrites.filter((w) => w.child === 'index-pack').map((w) => w.bytes)).toEqual(THIN_CHUNKS.chunks.map((c) => c.length));
  });

  test('the manifest check passes its 15 s budget: null (the push is forwarded), and the index-pack child it waits on is killed', async () => {
    hangs = (args) => args[0] === 'index-pack';
    const pending = pushedManifestSyntaxError(project, MOVES_MAIN[0]!, THIN_CHUNKS);
    await firstIndexPackWrite(pending);
    expect(spawned.map((args) => args[0])).toContain('index-pack');
    jest.advanceTimersByTime(15_000);
    expect(await pending).toBeNull();
    await checkSettled();
    expect(killed).toEqual(['index-pack']);
  });

  test('the push lets its pack go while index-pack is still reading: no further chunk is written', async () => {
    hangs = (args) => args[0] === 'index-pack';
    // index-pack's stdin is full after each write: the writer waits for 'drain'.
    stdinAccepts = (args) => args[0] !== 'index-pack';
    const pack = { chunks: [...THIN_CHUNKS.chunks], length: THIN_CHUNKS.length };
    const pending = pushedManifestSyntaxError(project, MOVES_MAIN[0]!, pack);
    await firstIndexPackWrite(pending);
    expect(stdinWrites.filter((w) => w.child === 'index-pack')).toHaveLength(1);
    // The push ends and empties the list in place (push-body.ts), then stdin drains.
    pack.chunks.length = 0;
    stdinOf['index-pack']!.emit('drain');
    for (let turn = 0; turn < 10; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    jest.advanceTimersByTime(15_000);
    expect(await pending).toBeNull();
    await checkSettled();
    expect(stdinWrites.filter((w) => w.child === 'index-pack').map((w) => w.bytes)).toEqual([THIN_CHUNKS.chunks[0]!.length]);
  });
});
