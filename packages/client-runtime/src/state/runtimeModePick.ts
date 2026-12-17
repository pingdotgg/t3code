import type { EnvironmentId, RuntimeMode, ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

import type { AtomCommandResult } from "./runtime.ts";

/**
 * Sends on a thread with the composer's permission pick. A turn on an existing thread runs with
 * the thread's saved mode, not the turn's, so a pick that differs is saved first and a refused
 * save stops the send. A thread's sends run one at a time: one that began during another's save
 * would compare its pick with a mode that save may not keep.
 */
export function createRuntimeModePickSends() {
  const tails = new Map<string, Promise<void>>();
  return <A, E>(input: {
    readonly thread: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
    /** The composer's pick; without one the send keeps the thread's mode. */
    readonly pick: RuntimeMode | undefined;
    /** The thread's mode as the composer shows it, read when this send's turn comes. */
    readonly threadRuntimeMode: () => RuntimeMode;
    readonly save: (runtimeMode: RuntimeMode) => Promise<AtomCommandResult<unknown, E>>;
    /** The thread holds the pick, so the composer can show the thread's mode again. */
    readonly onSaved: (runtimeMode: RuntimeMode) => void;
    readonly send: (runtimeMode: RuntimeMode) => Promise<AtomCommandResult<A, E>>;
  }): Promise<AtomCommandResult<A, E>> => {
    const key = JSON.stringify([input.thread.environmentId, input.thread.threadId]);
    const sent = (tails.get(key) ?? Promise.resolve()).then(async () => {
      const { pick } = input;
      if (pick === undefined) return input.send(input.threadRuntimeMode());
      if (pick !== input.threadRuntimeMode()) {
        const saved = await input.save(pick);
        if (saved._tag === "Failure") return AsyncResult.failure<A, E>(saved.cause);
      }
      input.onSaved(pick);
      return input.send(pick);
    });
    const tail = sent.then(
      () => {},
      () => {},
    );
    tails.set(key, tail);
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return sent;
  };
}
