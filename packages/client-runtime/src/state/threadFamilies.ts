import { msg } from "gt-i18n";
import { translatableMessage } from "../errors/translatable.ts";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadFamily,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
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
import { arrayElementsEqual, parseThreadKey, threadKey } from "./entities.ts";
import { createEnvironmentQueryAtomFamily, selectEnvironmentQueryData } from "./runtime.ts";
import type { EnvironmentShellState } from "./shell.ts";
import { getShellArrayReplacementIndex, replaceShellArrayAt } from "./shellReducer.ts";
import { deriveThreadSubagentsOverview } from "./threadSubagents.ts";

const EMPTY_FAMILY: OrchestrationV2ThreadFamily = { snapshotSequence: 0, threads: [] };
const EMPTY_READS: ReadonlyArray<OrchestrationV2ThreadFamily> = [];

interface MountedRows {
  readonly rows: Atom.Atom<ReadonlyArray<OrchestrationV2ThreadFamily> | null>;
  readonly count: number;
}
const EMPTY_MOUNTS: ReadonlyMap<string, MountedRows> = new Map();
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
  // Replacing the session can interrupt the old read before the new one starts.
  if (AsyncResult.isFailure(result))
    return Cause.hasInterruptsOnly(result.cause) ? "pending" : "failed";
  return AsyncResult.isSuccess(result) ? "settled" : "pending";
}

/** How many agents run in a thread, whichever turn or agent started them, as the Agents sheet counts. */
export function createThreadActiveAgentCountAtom(input: {
  readonly subagentsSourceAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<Parameters<typeof deriveThreadSubagentsOverview>[0]["projection"]>;
  readonly descendantSubagentsAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<ReadonlyArray<OrchestrationV2ThreadShell>>;
  readonly excludedSubagentIdsAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<ReadonlySet<ThreadId> | null>;
}) {
  const family = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make(
      (get) =>
        deriveThreadSubagentsOverview({
          currentThreadId: ref.threadId,
          projection: get(input.subagentsSourceAtom(ref)),
          shells: get(input.descendantSubagentsAtom(ref)),
          excludedChildIds: get(input.excludedSubagentIdsAtom(ref)),
        }).liveCount,
    ).pipe(Atom.withLabel(`environment-thread-active-agents:${key}`));
  });
  const none = Atom.make(0);
  return (ref: ScopedThreadRef | null) => (ref === null ? none : family(threadKey(ref)));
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
  openThread?: {
    /** Threads an open thread shows, null until it loads (`relatedThreadIdsAtom`). */
    readonly relatedThreadIdsAtom: (
      ref: ScopedThreadRef,
    ) => Atom.Atom<ReadonlyArray<ThreadId> | null>;
    /** How many of its other direct subagents to read with it. */
    readonly otherSubagentLimit: number;
  },
) {
  const shellStateValue = (state: AsyncResult.AsyncResult<EnvironmentShellState, E>) =>
    AsyncResult.getOrElse(state, () => null);
  const generationAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => shellStateValue(get(shellStateAtom(environmentId)))?.generation ?? 0).pipe(
      Atom.withLabel(`environment-shell-generation:${environmentId}`),
    ),
  );

  const readSessionConfig = Effect.fn("ThreadFamilies.readSessionConfig")(function* () {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const session = yield* SubscriptionRef.get(supervisor.session);
    if (Option.isNone(session)) {
      return yield* new EnvironmentRpcUnavailableError({
        environmentId: supervisor.target.environmentId,
        ...translatableMessage(msg("The environment has no session.")),
      });
    }
    // A config failure fails the read: an empty family would read as "the thread is gone".
    return yield* session.value.initialConfig;
  });

  // Read again after both a full snapshot and a cache resume.
  const familyQueryAtom = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:orchestration:thread-family",
    staleTimeMs: Number.POSITIVE_INFINITY,
    idleTtlMs: 60_000,
    execute: Effect.fn("ThreadFamilies.read")(function* (input: {
      readonly threadId: ThreadId;
      readonly generation: number;
    }) {
      const config = yield* readSessionConfig();
      // Servers without families send every child in the shell, so absent means gone.
      if (config.shellThreadFamilies !== true) return EMPTY_FAMILY;
      return yield* request(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, {
        threadId: input.threadId,
        omitSubagentIssues: true,
        compactShell: true,
        compactIds: true,
      });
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

  /** Null from a server that cannot narrow a family. */
  const openThreadQueryAtom = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:orchestration:open-thread-family",
    staleTimeMs: Number.POSITIVE_INFINITY,
    idleTtlMs: 60_000,
    execute: Effect.fn("ThreadFamilies.readOpenThread")(function* (input: {
      readonly threadId: ThreadId;
      readonly generation: number;
      readonly relatedThreadIds: ReadonlyArray<ThreadId>;
      readonly afterRemoval: number;
    }) {
      const config = yield* readSessionConfig();
      if (config.relatedThreadFamilies !== true) return null;
      return yield* request(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, {
        threadId: input.threadId,
        relatedThreadIds: input.relatedThreadIds,
        otherSubagentLimit: openThread?.otherSubagentLimit ?? 1,
        omitSubagentIssues: true,
        compactShell: true,
        compactIds: true,
      });
    }),
  });
  const removedAtAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => shellStateValue(get(shellStateAtom(environmentId)))?.removedAt ?? null),
  );
  const shellLists = (state: EnvironmentShellState | null, ids: ReadonlyArray<ThreadId>) => {
    const unseen = new Set(ids);
    const threads = state === null ? undefined : Option.getOrNull(state.snapshot)?.threads;
    // New threads are last.
    for (let index = (threads?.length ?? 0) - 1; index >= 0 && unseen.size > 0; index -= 1) {
      unseen.delete(threads![index]!.id);
    }
    return unseen.size === 0;
  };

  type FamilyResult = Atom.Type<ReturnType<typeof familyAtom>>;
  interface OpenThread {
    readonly generation: number;
    readonly known: ReadonlySet<ThreadId>;
    readonly afterRemoval: number;
    readonly query: ReturnType<typeof openThreadQueryAtom>;
    readonly result: FamilyResult;
    readonly rows: ReadonlyArray<OrchestrationV2ThreadFamily> | null;
  }
  const openThreadStateAtom = Atom.family((key: string) => {
    const [environmentId, threadId] = JSON.parse(key) as [EnvironmentId, ThreadId];
    return Atom.make((get): OpenThread | null => {
      const generation = get(generationAtom(environmentId));
      // Starts before the thread loads, with no ids, so what it names first is not held up.
      const related =
        (openThread && get(openThread.relatedThreadIdsAtom({ environmentId, threadId }))) ?? [];
      const removedAt = get(removedAtAtom(environmentId));
      if (generation === 0) return null;
      const self = Option.getOrNull(get.self<OpenThread | null>());
      const previous = self?.generation === generation ? self : null;
      let known = previous?.known ?? new Set(related);
      let afterRemoval = previous?.afterRemoval ?? 0;
      let query = previous?.query;
      const answer = query === undefined ? null : get(query);
      const read = answer !== null && AsyncResult.isSuccess(answer) ? answer.value : undefined;
      // A server that cannot narrow the family has sent all of it, so nothing is left to read.
      if (read !== null) {
        const added = related.filter((id) => !known.has(id));
        // A subagent that starts while the thread is open is in the shell already.
        let again =
          added.length > 0 &&
          !shellLists(shellStateValue(get.once(shellStateAtom(environmentId))), added);
        if (added.length > 0) known = new Set([...known, ...added]);
        // A removal can make room for a subagent this read left out.
        if (
          read !== undefined &&
          answer?.waiting === false &&
          (read.omittedSubagentCount ?? 0) > 0
        ) {
          const latest = Math.max(read.snapshotSequence, afterRemoval);
          for (const sequence of removedAt?.values() ?? []) {
            if (sequence > latest && sequence > afterRemoval) {
              afterRemoval = sequence;
              again = true;
            }
          }
        }
        if (query === undefined || again) {
          query = openThreadQueryAtom({
            environmentId,
            input: { threadId, generation, relatedThreadIds: [...known].sort(), afterRemoval },
          });
        }
      }
      const current = get(query!);
      const result =
        AsyncResult.isSuccess(current) && current.value === null
          ? get(familyAtom(key))
          : (current as FamilyResult);
      const family = selectEnvironmentQueryData(result);
      // The rows of the last read stay until the next one answers.
      const rows =
        family === null || previous?.rows?.[0] === family ? (previous?.rows ?? null) : [family];
      return { generation, known, afterRemoval, query: query!, result, rows };
    }).pipe(Atom.withLabel(`environment-open-thread-state:${key}`));
  });
  const openThreadAtom = Atom.family((key: string) =>
    Atom.map(
      openThreadStateAtom(key),
      (state) => state?.result ?? AWAITING_AUTHORITATIVE_SHELL,
    ).pipe(Atom.withLabel(`environment-open-thread:${key}`)),
  );
  const openThreadRowsAtom = Atom.family((key: string) =>
    Atom.map(openThreadStateAtom(key), (state) => state?.rows ?? null).pipe(
      Atom.withLabel(`environment-open-thread-rows:${key}`),
    ),
  );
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
    Atom.make((get) => {
      const family = selectEnvironmentQueryData(get(familyAtom(key)));
      return family === null ? null : [family];
    }).pipe(Atom.withLabel(`environment-thread-family-rows:${key}`)),
  );

  const omittedSubagentCountAtom = Atom.family((key: string) => {
    const [environmentId] = JSON.parse(key) as [EnvironmentId, ThreadId];
    return Atom.make((get) => {
      const omitted = get(openThreadStateAtom(key))?.rows?.[0]?.omittedSubagentCount ?? 0;
      const wholeFamilyShown =
        omitted > 0 &&
        get(mountsAtom(environmentId)).has(`family:${key}`) &&
        get(familyRowsAtom(key)) !== null;
      return wholeFamilyShown ? 0 : omitted;
    }).pipe(Atom.withLabel(`environment-open-thread-omitted-subagents:${key}`));
  });

  /**
   * Merges `rows` behind the shell rows until the returned release runs. Reads read under `key`
   * share one entry; each read's `snapshotSequence` decides which removals drop its rows.
   */
  const mountRows = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    key: string,
    rows: MountedRows["rows"],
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

  const mountAtom = Atom.family((key: string) => {
    const [environmentId, threadId] = JSON.parse(key) as [EnvironmentId, ThreadId, string];
    return Atom.make((get) => {
      const release = mount(get.registry, environmentId, threadId);
      get.addFinalizer(release);
      return null;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-family-mount:${key}`));
  });

  const openThreadMountAtom = Atom.family((key: string) => {
    const [environmentId] = JSON.parse(key) as [EnvironmentId, ThreadId];
    return Atom.make((get) => {
      const { registry } = get;
      get.addFinalizer(mountRows(registry, environmentId, `open:${key}`, openThreadRowsAtom(key)));
      // Opening the thread again after a failure retries, as `mount` does.
      if (threadFamilyRead(registry.get(openThreadAtom(key))) === "failed") {
        const state = registry.get(openThreadStateAtom(key));
        if (state !== null) registry.refresh(state.query);
      }
      return null;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-open-thread-mount:${key}`));
  });

  const snapshotAtom = Atom.family((environmentId: EnvironmentId) => {
    interface FamilySnapshot {
      readonly mounts: ReadonlyMap<string, MountedRows>;
      readonly reads: ReadonlyMap<MountedRows["rows"], typeof EMPTY_READS> | null;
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
      // A cache resume retains removal history. A full snapshot clears it and invalidates old reads.
      const retained = state.generation === 0 || state.resumedFromCache ? previous : null;
      // A read from before the latest authoritative snapshot can hold threads removed before it,
      // and that snapshot cleared those removals; such reads (a cached search) wait for new ones.
      const cut = snapshot.olderSettled?.asOfSequence ?? 0;
      const reads = mounts.size === 0 ? null : new Map<MountedRows["rows"], typeof EMPTY_READS>();
      const families =
        reads === null
          ? EMPTY_READS
          : [...mounts.values()].flatMap(({ rows }) => {
              const current = get(rows) ?? retained?.reads?.get(rows) ?? EMPTY_READS;
              const valid = current.filter((read) => read.snapshotSequence >= cut);
              reads.set(rows, valid);
              return valid;
            });
      // Most shell updates move only the cursor. With the same rows, removals and families, keep
      // the merged rows so thread lists skip their rebuild.
      let merged = snapshot;
      if (
        previous !== null &&
        previous.snapshot.threads === snapshot.threads &&
        previous.removedAt === state.removedAt &&
        arrayElementsEqual(previous.families, families)
      ) {
        if (previous.snapshot === snapshot && previous.mounts === mounts) return previous;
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
          return { snapshot, removedAt: state.removedAt, families, merged, mounts, reads };
        }
        const extras = threadFamilyRowsMissingFromShell({
          shellThreads: snapshot.threads,
          removedAt: state.removedAt,
          families,
        });
        if (extras.length > 0) merged = { ...snapshot, threads: [...snapshot.threads, ...extras] };
      }
      return { snapshot, removedAt: state.removedAt, families, merged, mounts, reads };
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
    /**
     * What an open thread shows of its family: itself, its ancestors, the threads its loaded turns
     * name, and a few of its other subagents. Unlike the family, it does not grow with them. An
     * older server answers with the family.
     */
    openThreadAtom: (environmentId: EnvironmentId, threadId: ThreadId) =>
      openThreadAtom(familyKey(environmentId, threadId)),
    /** Direct subagents `openThreadAtom` left out, 0 while the whole family is merged. */
    omittedSubagentCountAtom: (environmentId: EnvironmentId, threadId: ThreadId) =>
      omittedSubagentCountAtom(familyKey(environmentId, threadId)),
    /** Atom that keeps `openThreadAtom`'s rows merged while it has a subscriber. */
    openThreadMountAtom: (environmentId: EnvironmentId, threadId: ThreadId) =>
      openThreadMountAtom(familyKey(environmentId, threadId)),
    mount,
    mountRows,
    readWithFamily,
    refresh,
  };
}
