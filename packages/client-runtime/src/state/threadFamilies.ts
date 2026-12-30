import { msg } from "gt-i18n";
import { translatableMessage } from "../errors/translatable.ts";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadFamily,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as EnvironmentRegistry from "../connection/registry.ts";
import { EnvironmentRpcUnavailableError, request } from "../rpc/client.ts";
import { arrayElementsEqual } from "./entities.ts";
import { createEnvironmentQueryAtomFamily, selectEnvironmentQueryData } from "./runtime.ts";
import type { EnvironmentShellState } from "./shell.ts";
import { getShellArrayReplacementIndex, replaceShellArrayAt } from "./shellReducer.ts";

const EMPTY_FAMILY: OrchestrationV2ThreadFamily = { snapshotSequence: 0, threads: [] };
const EMPTY_READS: ReadonlyArray<OrchestrationV2ThreadFamily> = [];
const NO_OLDER_PAGES: ReadonlyArray<ReadonlyArray<ThreadId>> = [];
const NONE_UNLOADED: ReadonlySet<ThreadId> = new Set();
const NONE_REMOVED: ReadonlyMap<ThreadId, number> = new Map();
const OLDER_PAGE_SIZE = 200;

interface MountedRows {
  readonly rows: Atom.Atom<ReadonlyArray<OrchestrationV2ThreadFamily>>;
  readonly count: number;
}
const EMPTY_MOUNTS: ReadonlyMap<string, MountedRows> = new Map();
// Generation 0 is the cached shell from before this session's first authoritative snapshot. A read
// for it would be thrown away once that snapshot lands, so it waits instead.
const AWAITING_AUTHORITATIVE_SHELL = AsyncResult.initial<never, never>(true);

interface FamilyReadInput {
  readonly threadId: ThreadId;
  readonly generation: number;
  /** The ids are one page of the subagents the newest part left out. */
  readonly part: "newest" | "whole" | ReadonlyArray<ThreadId>;
}

/** Whether a family read can decide anything yet. Only a settled read can prove a thread is gone. */
export type ThreadFamilyRead = "pending" | "failed" | "settled";

export function threadFamilyRead(
  result: AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, unknown>,
): ThreadFamilyRead {
  // A failure whose retry is in flight is pending, so callers do not restart that retry.
  if (result.waiting) return "pending";
  if (AsyncResult.isFailure(result)) return "failed";
  return AsyncResult.isSuccess(result) ? "settled" : "pending";
}

/**
 * Family rows the shell does not have. A shell row is at least as new as any family copy, since
 * shell deltas carry every change; a family copy read before the shell removed that thread is
 * stale.
 */
function threadFamilyRowsMissingFromShell(input: {
  readonly shellThreads: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly families: ReadonlyArray<OrchestrationV2ThreadFamily>;
  readonly removedAt: ReadonlyMap<ThreadId, number>;
}): ReadonlyArray<OrchestrationV2ThreadShell> {
  const present = new Set<ThreadId>(input.shellThreads.map((thread) => thread.id));
  const missing: OrchestrationV2ThreadShell[] = [];
  for (const family of input.families) {
    for (const thread of family.threads) {
      if (present.has(thread.id)) continue;
      if ((input.removedAt.get(thread.id) ?? -1) > family.snapshotSequence) continue;
      present.add(thread.id);
      missing.push(thread);
    }
  }
  return missing;
}

/**
 * Reads the rows a shell leaves out: a family is every active thread sharing a `rootThreadId`, read
 * once per shell generation, except that `loadOlder` pages a large one's older subagents. Shelf pages
 * and search rows use `mountRows`. All merge behind shell rows, which win, and are never persisted.
 */
export function createThreadFamilyAtoms<R, ER, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  shellStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentShellState, E>>,
) {
  const shellStateValue = (state: AsyncResult.AsyncResult<EnvironmentShellState, E>) =>
    AsyncResult.getOrElse(state, () => null);
  const generationAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => shellStateValue(get(shellStateAtom(environmentId)))?.generation ?? 0).pipe(
      Atom.withLabel(`environment-shell-generation:${environmentId}`),
    ),
  );

  // The generation is part of the key, so a read from before the latest authoritative snapshot is
  // never used again, even while a new read is pending or failed.
  const familyQueryAtom = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:orchestration:thread-family",
    staleTimeMs: Number.POSITIVE_INFINITY,
    idleTtlMs: 60_000,
    execute: Effect.fn("ThreadFamilies.read")(function* (input: FamilyReadInput) {
      const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      const session = yield* SubscriptionRef.get(supervisor.session);
      if (Option.isNone(session)) {
        return yield* new EnvironmentRpcUnavailableError({
          environmentId: supervisor.target.environmentId,
          ...translatableMessage(msg("The environment has no session.")),
        });
      }
      // A config failure fails the read: an empty family would read as "the thread is gone".
      const config = yield* session.value.initialConfig;
      // Servers without families send every child in the shell, so absent means gone.
      if (config.shellThreadFamilies !== true) return EMPTY_FAMILY;
      return yield* request(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, {
        threadId: input.threadId,
        ...(input.part === "newest" ? { acceptPartial: true } : {}),
        ...(typeof input.part === "string" ? {} : { threadIds: input.part }),
        compactShell: true,
        compactIds: true,
      });
    }),
  });
  const queryFor = (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    generation: number,
    part: FamilyReadInput["part"] = "newest",
  ) => familyQueryAtom({ environmentId, input: { threadId, generation, part } });

  const familyAtom = Atom.family((key: string) => {
    const [environmentId, threadId] = JSON.parse(key) as [EnvironmentId, ThreadId];
    return Atom.make((get) => {
      const generation = get(generationAtom(environmentId));
      return generation === 0
        ? AWAITING_AUTHORITATIVE_SHELL
        : get(queryFor(environmentId, threadId, generation));
    }).pipe(Atom.withLabel(`environment-thread-family:${key}`));
  });
  const familyKey = (environmentId: EnvironmentId, threadId: ThreadId) =>
    JSON.stringify([environmentId, threadId]);

  /** Reads the current generation's family again, or its failed pages when only those failed. */
  const refresh = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => {
    const generation = registry.get(generationAtom(environmentId));
    if (generation === 0) return;
    const family = queryFor(environmentId, threadId, generation);
    const failedPages = registry
      .get(olderReadsAtom(familyKey(environmentId, threadId)))
      .filter(({ result }) => threadFamilyRead(result) === "failed");
    for (const { query } of failedPages) registry.refresh(query);
    if (failedPages.length === 0 || threadFamilyRead(registry.get(family)) === "failed") {
      registry.refresh(family);
    }
  };

  // Mounts can precede the first list subscriber. A debug label on this long-lived
  // atom can retain the last merged snapshot through its captured stack.
  const mountsAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make(EMPTY_MOUNTS).pipe(Atom.keepAlive),
  );

  // Pages keep the ids they were asked for, so a repeated read of the newest part never moves them.
  const olderPagesAtom = Atom.family((_generationKey: string) =>
    Atom.make(NO_OLDER_PAGES).pipe(Atom.setIdleTTL(60_000)),
  );
  const olderPagesFor = (key: string, generation: number) =>
    olderPagesAtom(JSON.stringify([key, generation]));

  const olderReadsAtom = Atom.family((key: string) => {
    const [environmentId, threadId] = JSON.parse(key) as [EnvironmentId, ThreadId];
    return Atom.make((get) => {
      const generation = get(generationAtom(environmentId));
      return get(olderPagesFor(key, generation)).map((threadIds) => {
        const query = queryFor(environmentId, threadId, generation, threadIds);
        return { threadIds, query, result: get(query) };
      });
    }).pipe(Atom.withLabel(`environment-thread-family-older:${key}`));
  });

  const familyRowsAtom = Atom.family((key: string) =>
    Atom.make((get): ReadonlyArray<OrchestrationV2ThreadFamily> => {
      const family = selectEnvironmentQueryData(get(familyAtom(key)));
      if (family === null) return EMPTY_READS;
      const older = get(olderReadsAtom(key)).flatMap(({ result }) => {
        const page = selectEnvironmentQueryData(result);
        return page === null ? [] : [page];
      });
      return [family, ...older];
    }).pipe(Atom.withLabel(`environment-thread-family-rows:${key}`)),
  );

  const removedAtAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) => shellStateValue(get(shellStateAtom(environmentId)))?.removedAt ?? NONE_REMOVED,
    ),
  );

  const unloadedSubagentIdsAtom = Atom.family((key: string) => {
    const [environmentId] = JSON.parse(key) as [EnvironmentId, ThreadId];
    return Atom.make((get): ReadonlySet<ThreadId> => {
      const family = selectEnvironmentQueryData(get(familyAtom(key)));
      if (family?.unloadedSubagentIds === undefined) return NONE_UNLOADED;
      const removedAt = get(removedAtAtom(environmentId));
      const unloaded = new Set(family.unloadedSubagentIds);
      for (const { threadIds, result } of get(olderReadsAtom(key))) {
        if (selectEnvironmentQueryData(result) === null) continue;
        for (const id of threadIds) unloaded.delete(id);
      }
      for (const [id, sequence] of removedAt) {
        if (sequence > family.snapshotSequence) unloaded.delete(id);
      }
      return unloaded;
    }).pipe(Atom.withLabel(`environment-thread-family-unloaded:${key}`));
  });

  const olderReadAtom = Atom.family((key: string) =>
    Atom.make((get): ThreadFamilyRead => {
      const reads = get(olderReadsAtom(key)).map(({ result }) => threadFamilyRead(result));
      return reads.includes("failed")
        ? "failed"
        : reads.includes("pending")
          ? "pending"
          : "settled";
    }).pipe(Atom.withLabel(`environment-thread-family-older-read:${key}`)),
  );

  /** Reads a page of the older subagents a large family's read left out: `around` and those near it. */
  const loadOlder = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    threadId: ThreadId,
    around: ThreadId,
  ) => {
    const key = familyKey(environmentId, threadId);
    const reads = registry.get(olderReadsAtom(key));
    if (reads.some(({ result }) => selectEnvironmentQueryData(result) === null)) return;
    const unloaded = Array.from(registry.get(unloadedSubagentIdsAtom(key)));
    const index = unloaded.indexOf(around);
    if (index === -1) return;
    // The list can render on either side of the row that asks first.
    const start = Math.max(0, index - OLDER_PAGE_SIZE / 2);
    const pages = olderPagesFor(key, registry.get(generationAtom(environmentId)));
    registry.set(pages, [...registry.get(pages), unloaded.slice(start, start + OLDER_PAGE_SIZE)]);
  };

  /** The whole family, for a handler that searches every row. Reads again only for a large one. */
  const wholeFamilyAtom = Atom.family((key: string) => {
    const [environmentId, threadId] = JSON.parse(key) as [EnvironmentId, ThreadId];
    return Atom.make((get) => {
      const newest = get(familyAtom(key));
      return selectEnvironmentQueryData(newest)?.unloadedSubagentIds === undefined
        ? newest
        : get(queryFor(environmentId, threadId, get(generationAtom(environmentId)), "whole"));
    }).pipe(Atom.withLabel(`environment-thread-family-whole:${key}`));
  });
  const wholeFamilyRowsAtom = Atom.family((key: string) =>
    Atom.make((get): ReadonlyArray<OrchestrationV2ThreadFamily> => {
      const family = selectEnvironmentQueryData(get(wholeFamilyAtom(key)));
      return family === null ? EMPTY_READS : [family];
    }).pipe(Atom.withLabel(`environment-thread-family-whole-rows:${key}`)),
  );

  /**
   * Merges `rows` behind the shell rows until the returned release runs. Reads read under `key`
   * share one entry; each read's `snapshotSequence` decides which removals drop its rows.
   */
  const mountRows = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    key: string,
    rows: Atom.Atom<ReadonlyArray<OrchestrationV2ThreadFamily>>,
  ): (() => void) => {
    const atom = mountsAtom(environmentId);
    const mounts = registry.get(atom);
    const entry = mounts.get(key);
    registry.set(
      atom,
      new Map(mounts).set(key, { rows: entry?.rows ?? rows, count: (entry?.count ?? 0) + 1 }),
    );
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (!registry.getNodes().has(atom)) return;
      const next = new Map(registry.get(atom));
      const entry = next.get(key);
      if (entry !== undefined && entry.count > 1)
        next.set(key, { ...entry, count: entry.count - 1 });
      else next.delete(key);
      registry.set(atom, next);
    };
  };

  /** Keeps a thread's family in the merged rows until the returned release runs. */
  const mount = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ): (() => void) => {
    const key = familyKey(environmentId, threadId);
    const release = mountRows(registry, environmentId, `family:${key}`, familyRowsAtom(key));
    // Mounting again after a failure retries instead of keeping the failure until reconnect.
    if (
      threadFamilyRead(registry.get(familyAtom(key))) === "failed" ||
      registry.get(olderReadAtom(key)) === "failed"
    ) {
      refresh(registry, environmentId, threadId);
    }
    return release;
  };

  /**
   * `read()` once the thread's whole family is merged in, or once its read fails or `timeoutMs` passes,
   * for a handler that needs a row the shell left out (a finished subagent) once.
   */
  const readWithFamily = <A>(
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    threadId: ThreadId,
    read: () => A,
    timeoutMs = 5_000,
    signal?: AbortSignal,
  ): Promise<A> => {
    if (signal?.aborted) {
      return Promise.resolve().then(read);
    }
    const key = familyKey(environmentId, threadId);
    const releaseNewest = mount(registry, environmentId, threadId);
    const releaseWhole = mountRows(
      registry,
      environmentId,
      `whole-family:${key}`,
      wholeFamilyRowsAtom(key),
    );
    const release = () => {
      releaseWhole();
      releaseNewest();
    };
    return new Promise<A>((resolve, reject) => {
      let done = false;
      let unsubscribe: (() => void) | undefined;
      let timeoutFiber: Fiber.Fiber<void> | undefined;
      const finish = () => {
        if (done) return;
        done = true;
        signal?.removeEventListener("abort", finish);
        if (timeoutFiber !== undefined) {
          Effect.runFork(Fiber.interrupt(timeoutFiber));
        }
        unsubscribe?.();
        try {
          resolve(read());
        } catch (error) {
          reject(error);
        } finally {
          release();
        }
      };
      signal?.addEventListener("abort", finish, { once: true });
      timeoutFiber = Effect.runFork(
        Effect.sleep(timeoutMs).pipe(Effect.andThen(Effect.sync(finish))),
      );
      unsubscribe = registry.subscribe(
        wholeFamilyAtom(key),
        (result) => {
          if (threadFamilyRead(result) !== "pending") finish();
        },
        { immediate: true },
      );
      if (done) unsubscribe();
    });
  };

  const mountAtom = Atom.family((key: string) => {
    const [environmentId, threadId] = JSON.parse(key) as [EnvironmentId, ThreadId, string];
    return Atom.make((get) => {
      const release = mount(get.registry, environmentId, threadId);
      get.addFinalizer(release);
      return null;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-family-mount:${key}`));
  });

  const snapshotAtom = Atom.family((environmentId: EnvironmentId) => {
    interface FamilySnapshot {
      readonly snapshot: OrchestrationV2ShellSnapshot;
      readonly removedAt: ReadonlyMap<ThreadId, number>;
      readonly families: ReadonlyArray<OrchestrationV2ThreadFamily>;
      readonly merged: OrchestrationV2ShellSnapshot;
    }
    const view = Atom.make((get): FamilySnapshot | null => {
      const state = shellStateValue(get(shellStateAtom(environmentId)));
      const snapshot = state === null ? null : Option.getOrNull(state.snapshot);
      const mounts = get(mountsAtom(environmentId));
      if (snapshot === null || state === null) return null;
      const previous = Option.getOrNull(get.self<FamilySnapshot | null>());
      // A read from before the latest authoritative snapshot can hold threads removed before it,
      // and that snapshot cleared those removals; such reads (a cached search) wait for new ones.
      const cut = snapshot.olderSettled?.asOfSequence ?? 0;
      const families =
        mounts.size === 0
          ? EMPTY_READS
          : [...mounts.values()].flatMap(({ rows }) =>
              get(rows).filter((read) => read.snapshotSequence >= cut),
            );
      // Most shell updates move only the cursor. With the same rows, removals and families, keep
      // the merged rows so thread lists skip their rebuild.
      let merged = snapshot;
      if (
        previous !== null &&
        previous.snapshot.threads === snapshot.threads &&
        previous.removedAt === state.removedAt &&
        arrayElementsEqual(previous.families, families)
      ) {
        if (previous.snapshot === snapshot) return previous;
        if (previous.merged !== previous.snapshot) {
          merged = { ...snapshot, threads: previous.merged.threads };
        }
      } else if (families.length > 0) {
        // A streaming tick replaces one shell row in place: the shell's ids, and so the extras,
        // stay the same. Replace that row in the merged rows and keep the replacement visible.
        const replaced =
          previous !== null &&
          previous.removedAt === state.removedAt &&
          arrayElementsEqual(previous.families, families)
            ? getShellArrayReplacementIndex(previous.snapshot.threads, snapshot.threads)
            : undefined;
        if (previous !== null && replaced !== undefined) {
          if (previous.merged !== previous.snapshot) {
            merged = {
              ...snapshot,
              threads: replaceShellArrayAt(
                previous.merged.threads,
                replaced,
                snapshot.threads[replaced]!,
              ),
            };
          }
          return { snapshot, removedAt: state.removedAt, families, merged };
        }
        const extras = threadFamilyRowsMissingFromShell({
          shellThreads: snapshot.threads,
          removedAt: state.removedAt,
          families,
        });
        if (extras.length > 0) merged = { ...snapshot, threads: [...snapshot.threads, ...extras] };
      }
      return { snapshot, removedAt: state.removedAt, families, merged };
    });
    return view.pipe(
      Atom.map((value) => value?.merged ?? null),
      Atom.withLabel(`environment-snapshot-with-families:${environmentId}`),
    );
  });

  return {
    /** The shell snapshot plus the rows of every mounted family. */
    snapshotAtom,
    /** The current generation's family read, for decisions that need a settled answer. */
    familyAtom: (environmentId: EnvironmentId, threadId: ThreadId) =>
      familyAtom(familyKey(environmentId, threadId)),
    /**
     * Active subagents under the thread that a settled read left out. Without a row, they are the
     * only ones that are not archived or deleted.
     */
    unloadedSubagentIdsAtom: (environmentId: EnvironmentId, threadId: ThreadId) =>
      unloadedSubagentIdsAtom(familyKey(environmentId, threadId)),
    /** The state of the pages `loadOlder` asked for. */
    olderReadAtom: (environmentId: EnvironmentId, threadId: ThreadId) =>
      olderReadAtom(familyKey(environmentId, threadId)),
    loadOlder,
    /** Atom that mounts a thread's family for as long as it has a subscriber (for `useAtomMount`). */
    mountAtom: (environmentId: EnvironmentId, threadId: ThreadId, scope = "default") =>
      mountAtom(JSON.stringify([environmentId, threadId, scope])),
    mount,
    mountRows,
    readWithFamily,
    refresh,
  };
}
