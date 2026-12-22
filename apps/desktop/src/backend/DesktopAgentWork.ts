import { DESKTOP_AGENT_WORK_PATH, DesktopAgentWork } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import type { AgentWork } from "../app/DesktopState.ts";
import type { DesktopBackendInstance } from "./DesktopBackendManager.ts";

// A quit waits for this answer. Too short, and a busy backend's agents are stopped without asking.
const ANSWER_TIMEOUT = "5 seconds";

/** Asks every local backend, WSL included, for the agents a quit would stop. */
export const readAgentWork = Effect.fn("desktop.readAgentWork")(function* (
  backends: Effect.Effect<readonly DesktopBackendInstance[]>,
  bootstrapToken: Effect.Effect<string>,
) {
  const httpClient = yield* HttpClient.HttpClient;
  const answers = yield* Effect.forEach(
    yield* backends,
    Effect.fnUntraced(function* (backend) {
      const { desiredRunning, ready } = yield* backend.snapshot;
      if (!desiredRunning) return Option.some({ threads: 0, needsInput: 0 });
      const config = yield* backend.currentConfig;
      if (!ready || Option.isNone(config)) return Option.none<DesktopAgentWork>();
      const token = yield* bootstrapToken;
      const request = HttpClientRequest.get(
        new URL(DESKTOP_AGENT_WORK_PATH, config.value.httpBaseUrl),
      ).pipe(HttpClientRequest.bearerToken(token));
      return yield* httpClient.execute(request).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(DesktopAgentWork)),
        Effect.timeout(ANSWER_TIMEOUT),
        Effect.tapError((error) =>
          Effect.logWarning("a backend did not say whether agents are working", {
            id: backend.id,
            error: String(error),
          }),
        ),
        Effect.option,
      );
    }),
    { concurrency: "unbounded" },
  );
  const known = answers.flatMap(Option.toArray);
  return {
    working: known.reduce((sum, { threads, needsInput }) => sum + threads - needsInput, 0),
    needsInput: known.reduce((sum, { needsInput }) => sum + needsInput, 0),
    complete: known.length === answers.length,
  } satisfies AgentWork;
});
