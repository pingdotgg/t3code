import type { JiraAgentTestProgress } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { parseJson, stringify, type JiraAgentStore } from "./JiraAgentStore.ts";

const KEY = "test_progress";

export const emptyTestProgress: JiraAgentTestProgress = {
  sessionId: null,
  eventReceived: false,
  via: null,
  commentPosted: false,
  workStarted: false,
  threadId: null,
  pipelineRunId: null,
  error: null,
};

export const readTestProgress = Effect.fn("JiraAgent.readTestProgress")(function* (
  store: JiraAgentStore["Service"],
) {
  const raw = yield* store.getConfig(KEY);
  if (raw === null) return emptyTestProgress;
  return { ...emptyTestProgress, ...parseJson<Partial<JiraAgentTestProgress>>(raw, {}) };
});

/** Starts a fresh checklist that follows the next session, or `sessionId`'s. */
export const armTestProgress = Effect.fn("JiraAgent.armTestProgress")(function* (
  store: JiraAgentStore["Service"],
  sessionId: string | null,
) {
  yield* store.setConfig(KEY, stringify({ ...emptyTestProgress, sessionId }));
});

/**
 * Updates the checklist when it follows `sessionId`, or when it waits for any session and `adopt`
 * is set, in which case it starts following that one. Writes only a real change.
 */
export const patchTestProgress = Effect.fn("JiraAgent.patchTestProgress")(function* (
  store: JiraAgentStore["Service"],
  sessionId: string | null,
  patch: Partial<JiraAgentTestProgress>,
  adopt = false,
) {
  const raw = yield* store.getConfig(KEY);
  if (raw === null) return;
  const current = { ...emptyTestProgress, ...parseJson<Partial<JiraAgentTestProgress>>(raw, {}) };
  if (current.sessionId !== null && current.sessionId !== sessionId) return;
  const follows = current.sessionId === null && sessionId !== null && !adopt;
  const next = stringify({
    ...current,
    ...patch,
    sessionId: follows ? current.sessionId : (sessionId ?? current.sessionId),
  });
  if (next !== stringify(current)) yield* store.setConfig(KEY, next);
});
