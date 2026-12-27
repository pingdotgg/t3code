import { DESKTOP_AGENT_WORK_PATH, DesktopAgentWork } from "@t3tools/contracts/desktopBootstrap";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { NO_AGENT_WORK, type AgentWork } from "../app/DesktopState.ts";
import type { DesktopBackendInstance } from "./DesktopBackendManager.ts";

// A quit waits this long for a hung backend before it asks without a count.
const ANSWER_TIMEOUT = "2 seconds";

/** Asks every local backend, WSL included, for the agents a quit would stop. */
export const readAgentWork = Effect.fn("desktop.readAgentWork")(function* (
  backends: Effect.Effect<readonly DesktopBackendInstance[]>,
  bootstrapToken: Effect.Effect<string>,
) {
  const httpClient = yield* HttpClient.HttpClient;
  const ask = Effect.fnUntraced(function* (backend: DesktopBackendInstance) {
    const { desiredRunning, ready, restartAttempt, activePid } = yield* backend.snapshot;
    if (!desiredRunning) return NO_AGENT_WORK;
    const config = yield* backend.currentConfig;
    if (!ready || Option.isNone(config)) {
      // A server that restarts resumes its threads before the app knows that it is up.
      const resumes = restartAttempt > 0 && Option.isSome(activePid);
      return { ...NO_AGENT_WORK, starting: !resumes, unknown: resumes };
    }
    const url = new URL(DESKTOP_AGENT_WORK_PATH, config.value.httpBaseUrl);
    const request = HttpClientRequest.get(url).pipe(
      HttpClientRequest.bearerToken(yield* bootstrapToken),
    );
    return yield* httpClient.execute(request).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(DesktopAgentWork)),
      Effect.timeout(ANSWER_TIMEOUT),
      Effect.map((work): AgentWork => ({ ...NO_AGENT_WORK, ...work })),
    );
  });
  const answers = yield* Effect.forEach(
    yield* backends,
    (backend) =>
      ask(backend).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("a backend did not say whether agents are working", cause).pipe(
            Effect.annotateLogs({ id: backend.id }),
            Effect.as<AgentWork>({ ...NO_AGENT_WORK, unknown: true }),
          ),
        ),
      ),
    { concurrency: "unbounded" },
  );
  return answers.reduce(
    (total, answer) => ({
      working: total.working + answer.working,
      needsInput: total.needsInput + answer.needsInput,
      starting: total.starting || answer.starting,
      unknown: total.unknown || answer.unknown,
    }),
    NO_AGENT_WORK,
  );
});
