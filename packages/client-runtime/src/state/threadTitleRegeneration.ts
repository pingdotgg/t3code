import type { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import type { ThreadTitleRegenerationOutcome } from "@t3tools/contracts/threadTitle";
import * as Effect from "effect/Effect";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

export interface TitleRegenerationRequest {
  readonly threadId: ThreadId;
  readonly requestId: CommandId;
  readonly sequence: number;
}

export interface TitleRegenerationSources {
  readonly snapshot: Atom.Atom<OrchestrationV2ShellSnapshot | null>;
  readonly disconnected: Atom.Atom<boolean>;
  readonly historyInvalidated: Atom.Atom<boolean>;
}

function settledOutcome(
  snapshot: OrchestrationV2ShellSnapshot | null,
  request: TitleRegenerationRequest,
): ThreadTitleRegenerationOutcome | null | undefined {
  if (snapshot === null) return undefined;
  if (snapshot.snapshotSequence < request.sequence) return undefined;
  const thread =
    snapshot.threads.find((candidate) => candidate.id === request.threadId) ??
    snapshot.archivedThreads.find((candidate) => candidate.id === request.threadId);
  if (thread === undefined) return null;
  const last = thread.lastTitleRegeneration;
  if (last?.requestId === request.requestId) {
    return last.message === undefined
      ? { status: last.status }
      : { status: last.status, message: last.message };
  }
  return thread.titleRegeneration?.requestId === request.requestId ? undefined : null;
}

export function waitForTitleRegenerationOutcome(
  registry: AtomRegistry.AtomRegistry,
  sources: TitleRegenerationSources,
  request: TitleRegenerationRequest,
): Effect.Effect<ThreadTitleRegenerationOutcome | null> {
  return Effect.callback((resume) => {
    let unsubscribes: ReadonlyArray<() => void> = [];
    const release = () => {
      for (const unsubscribe of unsubscribes) unsubscribe();
      unsubscribes = [];
    };
    const check = () => {
      let outcome = registry.get(sources.historyInvalidated)
        ? null
        : settledOutcome(registry.get(sources.snapshot), request);
      if (outcome === undefined && registry.get(sources.disconnected)) outcome = null;
      if (outcome === undefined) return;
      release();
      resume(Effect.succeed(outcome));
    };
    unsubscribes = [
      registry.subscribe(sources.snapshot, check),
      registry.subscribe(sources.disconnected, check),
      registry.subscribe(sources.historyInvalidated, check),
    ];
    check();
    return Effect.sync(release);
  });
}
