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
 * `adopt` is set, in which case it starts following that session. Writes only a real change.
 */
export const patchTestProgress = Effect.fn("LinearAgent.patchTestProgress")(function* (
  store: LinearAgentStore["Service"],
  sessionId: string | null,
  patch: Partial<LinearAgentTestProgress>,
  adopt = false,
) {
  const raw = yield* store.getConfig(KEY);
  if (raw === null) return;
  const current = { ...emptyTestProgress, ...parseJson<Partial<LinearAgentTestProgress>>(raw, {}) };
  if (current.sessionId !== null && current.sessionId !== sessionId) return;
  const follows = current.sessionId === null && sessionId !== null && !adopt;
  const next = stringify({
    ...current,
    ...patch,
    sessionId: follows ? current.sessionId : (sessionId ?? current.sessionId),
  });
  if (next !== stringify(current)) yield* store.setConfig(KEY, next);
});
