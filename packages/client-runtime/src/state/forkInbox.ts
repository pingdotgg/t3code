import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as Fiber from "effect/Fiber";
import type { ThreadPendingUserInput } from "./threadRequests.ts";

export function forkInboxSelection(
  requests: readonly ThreadPendingUserInput[],
  selected: string | null,
) {
  // Provider forms share a question cursor and one submission for the whole bundle.
  const forms = requests.filter(
    (request) => request.responseMode !== "message" || request.questions.length !== 1,
  );
  if (forms.length) return { choices: [], active: forms };
  return {
    choices: requests,
    active: requests.filter((request) => request.requestId === selected),
  };
}

export function forkInboxLabel(request: ThreadPendingUserInput) {
  const q = request.questions[0];
  return q?.header && q.header !== "Question" ? q.header : q?.question;
}

export function forkInboxThreads<
  T extends { readonly hasPendingUserInput: boolean; readonly archivedAt: string | null },
>(threads: readonly T[]) {
  return threads.filter((thread) => thread.hasPendingUserInput && thread.archivedAt === null);
}

import type { AtomRegistry, Atom, AsyncResult } from "effect/reactivity";
import type {
  ProviderAuthState,
  RuntimeRequestId,
  ScopedThreadRef,
  ProviderInstanceId,
} from "@t3tools/contracts";

export interface ForkSignInTarget {
  readonly threadRef: ScopedThreadRef;
  readonly requestId: RuntimeRequestId;
  readonly questionId: string;
  readonly instanceId: ProviderInstanceId;
}

// Follow the attempt the user started even if the card unmounts. A different
// flow for the same account must never complete this request.
const attempts = new WeakMap<AtomRegistry.AtomRegistry, Map<string, () => void>>();
export function forkWatchSignIn<E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<ProviderAuthState, E>>,
  target: ForkSignInTarget,
  started: ProviderAuthState,
  respond: (command: {
    environmentId: ScopedThreadRef["environmentId"];
    input: {
      threadId: ScopedThreadRef["threadId"];
      requestId: RuntimeRequestId;
      answers: Record<string, string>;
    };
  }) => void,
) {
  if (!started.flowId || started.instanceId !== target.instanceId) return;
  let closed = false;
  const lifetime = started.expiresAt
    ? Date.parse(started.expiresAt) - Effect.runSync(Clock.currentTimeMillis)
    : 30 * 60_000;
  if (lifetime <= 0) return;
  const active = attempts.get(registry) ?? new Map<string, () => void>();
  attempts.set(registry, active);
  const key = JSON.stringify([target.threadRef.environmentId, target.instanceId]);
  active.get(key)?.();
  active.set(key, close);
  const timeout = Effect.runFork(Effect.delay(Effect.sync(close), lifetime));
  function close() {
    if (closed) return;
    closed = true;
    active.delete(key);
    Effect.runFork(Fiber.interrupt(timeout));
    unsubscribe();
  }
  function observe(state: ProviderAuthState) {
    if (closed || state.instanceId !== target.instanceId || state.flowId !== started.flowId) return;
    if (state.phase === "cancelled" || state.phase === "failed") close();
    if (state.phase !== "succeeded") return;
    close();
    respond({
      environmentId: target.threadRef.environmentId,
      input: {
        threadId: target.threadRef.threadId,
        requestId: target.requestId,
        answers: { [target.questionId]: "Signed in to " + target.instanceId + "." },
      },
    });
  }
  const unsubscribe = registry.subscribe(atom, (result) => {
    if (result._tag === "Success") observe(result.value);
  });
  observe(started);
  const current = registry.get(atom);
  if (current._tag === "Success") observe(current.value);
  return close;
}
