import { DESKTOP_AGENT_WORK_PATH, DesktopAgentWork } from "@t3tools/contracts/desktopBootstrap";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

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
  const ask = Effect.fnUntraced(function* (backend: DesktopBackendInstance) {
    const { desiredRunning, ready } = yield* backend.snapshot;
    if (!desiredRunning) return Option.some<DesktopAgentWork>({ working: 0, needsInput: 0 });
    const config = yield* backend.currentConfig;
    if (!ready || Option.isNone(config)) return Option.none<DesktopAgentWork>();
    const url = new URL(DESKTOP_AGENT_WORK_PATH, config.value.httpBaseUrl);
    const request = HttpClientRequest.get(url).pipe(
      HttpClientRequest.bearerToken(yield* bootstrapToken),
    );
    return yield* httpClient
      .execute(request)
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(DesktopAgentWork)),
        Effect.timeout(ANSWER_TIMEOUT),
        Effect.asSome,
      );
  });
  const answers = yield* Effect.forEach(
    yield* backends,
    (backend) =>
      ask(backend).pipe(
        // A failed lookup must not keep a window from closing or an app from quitting.
        Effect.catchCause((cause) =>
          Effect.logWarning("a backend did not say whether agents are working", cause).pipe(
            Effect.annotateLogs({ id: backend.id }),
            Effect.as(Option.none<DesktopAgentWork>()),
          ),
        ),
      ),
    { concurrency: "unbounded" },
  );
  const known = answers.flatMap(Option.toArray);
  return {
    working: known.reduce((sum, { working }) => sum + working, 0),
    needsInput: known.reduce((sum, { needsInput }) => sum + needsInput, 0),
    complete: known.length === answers.length,
  } satisfies AgentWork;
});
