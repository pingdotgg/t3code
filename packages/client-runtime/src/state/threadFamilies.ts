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

interface MountedRows {
  readonly rows: Atom.Atom<ReadonlyArray<OrchestrationV2ThreadFamily>>;
  readonly count: number;
}
const EMPTY_MOUNTS: ReadonlyMap<string, MountedRows> = new Map();
// A thread can have tens of thousands of finished subagents, and each costs the server several
// disk reads. A family that fits one page is one request, as it always was. A longer one shows its
// newest page first and reads the rest in pages short enough that a read nobody waits for any more
// ends within one of them.
const FAMILY_PAGE = 1_000;
// Generation 0 is the cached shell from before this session's first authoritative snapshot. A read
// for it would be thrown away once that snapshot lands, so it waits instead.
const AWAITING_AUTHORITATIVE_SHELL = AsyncResult.initial<never, never>(true);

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
 * Shells with `omitIdleSubagents` or `omitOlderSettled` leave rows to on-demand reads: a family is
 * every active thread sharing a `lineage.rootThreadId`, read once per shell generation; shelf pages
 * and search rows mount through `mountRows`. All merge behind shell rows, which win (deltas carry
 * every change), and are never persisted.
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
    execute: Effect.fn("ThreadFamilies.read")(function* (
      input: {
        readonly threadId: ThreadId;
        readonly generation: number;
      },
      emit: (value: OrchestrationV2ThreadFamily) => Effect.Effect<void>,
    ) {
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
      const readPage = (before?: number) =>
        request(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, {
          threadId: input.threadId,
          compactShell: true,
          compactIds: true,
          limit: FAMILY_PAGE,
          ...(before === undefined ? {} : { before }),
        });
      // A server without pages ignores `limit` and answers with the whole family.
      const first = yield* readPage();
      if (first.nextCursor === undefined) return first;
      // Provisional: the read stays pending, so nothing decides a thread is gone from this page.
      yield* emit(first);
      const threads = [...first.threads];
      let snapshotSequence = first.snapshotSequence;
      let before: number | undefined = first.nextCursor;
      while (before !== undefined) {
        const page: OrchestrationV2ThreadFamily = yield* readPage(before);
        for (const thread of page.threads) threads.push(thread);
        // The oldest page's sequence: a thread removed after any page was read stays removed.
        snapshotSequence = Math.min(snapshotSequence, page.snapshotSequence);
        before = page.nextCursor;
      }
      const { nextCursor: _, ...family } = first;
      return { ...family, snapshotSequence, threads };
    }),
  });
  const queryFor = (environmentId: EnvironmentId, threadId: ThreadId, generation: number) =>
    familyQueryAtom({ environmentId, input: { threadId, generation } });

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

  /** Reads the current generation's family again, so a failed read does not last the session. */
  const refresh = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => {
    const generation = registry.get(generationAtom(environmentId));
    if (generation !== 0) registry.refresh(queryFor(environmentId, threadId, generation));
  };

  // Mounts can precede the first list subscriber. A debug label on this long-lived
  // atom can retain the last merged snapshot through its captured stack.
  const mountsAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make(EMPTY_MOUNTS).pipe(Atom.keepAlive),
  );

  const familyRowsAtom = Atom.family((key: string) =>
    Atom.make((get): ReadonlyArray<OrchestrationV2ThreadFamily> => {
      const family = selectEnvironmentQueryData(get(familyAtom(key)));
      return family === null ? EMPTY_READS : [family];
    }).pipe(Atom.withLabel(`environment-thread-family-rows:${key}`)),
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
    if (threadFamilyRead(registry.get(familyAtom(key))) === "failed") {
      refresh(registry, environmentId, threadId);
    }
    return release;
  };

  /**
   * `read()` once the thread's family is merged in, or once its read fails or `timeoutMs` passes,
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
    const release = mount(registry, environmentId, threadId);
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
        familyAtom(familyKey(environmentId, threadId)),
        (result) => {
          if (threadFamilyRead(result) !== "pending") finish();
        },
        { immediate: true },
      );
      if (done) unsubscribe();
    });
  };

  /**
   * The thread's family as soon as it holds the thread's own row, which the first page of a long
   * family can before the rest arrive; else the settled family. Null when the read fails or
   * `timeoutMs` passes: only a settled family says the thread is gone.
   */
  const readThreadFamily = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    threadId: ThreadId,
    timeoutMs = 5_000,
  ): Promise<OrchestrationV2ThreadFamily | null> =>
    new Promise((resolve) => {
      let done = false;
      let unsubscribe: (() => void) | undefined;
      let timeoutFiber: Fiber.Fiber<void> | undefined;
      const finish = (family: OrchestrationV2ThreadFamily | null) => {
        if (done) return;
        done = true;
        if (timeoutFiber !== undefined) Effect.runFork(Fiber.interrupt(timeoutFiber));
        unsubscribe?.();
        resolve(family);
      };
      timeoutFiber = Effect.runFork(
        Effect.sleep(timeoutMs).pipe(Effect.andThen(Effect.sync(() => finish(null)))),
      );
      unsubscribe = registry.subscribe(
        familyAtom(familyKey(environmentId, threadId)),
        (result) => {
          const read = threadFamilyRead(result);
          if (read === "failed") return finish(null);
          if (!AsyncResult.isSuccess(result)) return;
          if (read === "settled" || result.value.threads.some((row) => row.id === threadId)) {
            finish(result.value);
          }
        },
        { immediate: true },
      );
      if (done) unsubscribe();
    });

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
    /** Atom that mounts a thread's family for as long as it has a subscriber (for `useAtomMount`). */
    mountAtom: (environmentId: EnvironmentId, threadId: ThreadId, scope = "default") =>
      mountAtom(JSON.stringify([environmentId, threadId, scope])),
    mount,
    mountRows,
    readWithFamily,
    readThreadFamily,
    refresh,
  };
}
