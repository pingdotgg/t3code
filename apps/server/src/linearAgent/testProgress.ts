import { type LinearAgentTestProgress } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import {
  emptyTestProgress,
  parseJson,
  stringify,
  type LinearAgentStore,
} from "./LinearAgentStore.ts";

const KEY = "test_progress";

export const readTestProgress = Effect.fn("LinearAgent.readTestProgress")(function* (
  store: LinearAgentStore["Service"],
) {
  const raw = yield* store.getConfig(KEY);
  if (raw === null) return emptyTestProgress;
  return { ...emptyTestProgress, ...parseJson<Partial<LinearAgentTestProgress>>(raw, {}) };
});

export const armTestProgress = Effect.fn("LinearAgent.armTestProgress")(function* (
  store: LinearAgentStore["Service"],
  sessionId: string | null,
) {
  yield* store.setConfig(KEY, stringify({ ...emptyTestProgress, sessionId }));
});

/**
 * Updates the test checklist when it follows `sessionId`, or when it waits for a mention and
 * `adopt` is set, in which case it starts following that session.
 */
export const patchTestProgress = Effect.fn("LinearAgent.patchTestProgress")(function* (
  store: LinearAgentStore["Service"],
  sessionId: string | null,
  patch: Partial<LinearAgentTestProgress>,
  adopt = false,
) {
  const current = yield* readTestProgress(store);
  const armed = (yield* store.getConfig(KEY)) !== null;
  if (!armed) return;
  if (current.sessionId !== null && current.sessionId !== sessionId) return;
  if (current.sessionId === null && sessionId !== null && !adopt) {
    yield* store.setConfig(KEY, stringify({ ...current, ...patch }));
    return;
  }
  yield* store.setConfig(
    KEY,
    stringify({ ...current, ...patch, sessionId: sessionId ?? current.sessionId }),
  );
});
