import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as ProcessRunner from "../processRunner.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { isForkAgentSentMessage } from "./ForkBotsShell.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

class ForkBotHubBearerError extends Schema.TaggedError<ForkBotHubBearerError>()(
  "ForkBotHubBearerError",
  { exitCode: Schema.NullOr(Schema.Number) },
) {
  override get message() {
    return `op read for the hub bearer exited ${String(this.exitCode)}.`;
  }
}

export type ForkBotRunTrigger = "scheduled" | "here" | "bot-sent" | "user";

/** What started a bot's run, read from the message that opened it. */
export function forkBotRunTrigger(
  message: Pick<
    OrchestrationV2ConversationMessage,
    "scheduledTaskId" | "senderThreadId" | "linkedSender" | "text"
  >,
): ForkBotRunTrigger {
  if (message.scheduledTaskId !== undefined) return "scheduled";
  if (/^\/here\b/.test(message.text.trim())) return "here";
  if (isForkAgentSentMessage(message)) return "bot-sent";
  return "user";
}

const FINISHED: Partial<
  Record<OrchestrationV2Run["status"], { exit: "ok" | "error"; word: string }>
> = {
  completed: { exit: "ok", word: "completed" },
  failed: { exit: "error", word: "failed" },
  // The hub has no cancelled exit; the detail says so.
  cancelled: { exit: "error", word: "cancelled" },
  interrupted: { exit: "error", word: "cancelled" },
  rolled_back: { exit: "error", word: "rolled back" },
};

export interface ForkBotRunPost {
  readonly job_id: string;
  readonly started_at: number;
  readonly finished_at?: number;
  readonly exit?: "ok" | "error";
  readonly detail: string;
  readonly reporter: "t3";
}

/** The hub row for one bot run: `started_at` is the run's own start, so start and finish pair up. */
export function forkBotRunPost(input: {
  readonly botId: string;
  readonly run: Pick<OrchestrationV2Run, "id" | "status" | "startedAt" | "completedAt">;
  readonly trigger: ForkBotRunTrigger;
  readonly finished: boolean;
}): ForkBotRunPost | null {
  const { run } = input;
  if (run.startedAt === null) return null;
  const base = {
    job_id: `t3.bot.${input.botId}`,
    started_at: DateTime.toEpochMillis(run.startedAt),
    reporter: "t3" as const,
  };
  if (!input.finished) return { ...base, detail: `started · ${input.trigger} · ${run.id}` };
  const finished = FINISHED[run.status];
  if (finished === undefined) return null;
  return {
    ...base,
    finished_at: DateTime.toEpochMillis(run.completedAt ?? run.startedAt),
    exit: finished.exit,
    detail: `${finished.word} · ${input.trigger} · ${run.id}`,
  };
}

/**
 * Fork: posts every bot run to the hub as job `t3.bot.<botId>`, a start once its provider turn
 * runs and a finish once the run ends. Off until Settings → Bots names the hub and its bearer.
 */
export class ForkBotHubReporter extends Context.Service<
  ForkBotHubReporter,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ForkBotHubReporter") {}

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const processes = yield* ProcessRunner.ProcessRunner;
  const http = yield* HttpClient.HttpClient;
  // The token never leaves this ref: not in logs, errors, or the hub detail.
  const bearer = yield* Ref.make<{ readonly reference: string; readonly token: string } | null>(
    null,
  );

  const readBearer = Effect.fn("ForkBotHubReporter.readBearer")(function* (reference: string) {
    const cached = yield* Ref.get(bearer);
    if (cached?.reference === reference) return cached.token;
    if (!reference.startsWith("op://")) return reference;
    const read = yield* processes.run({
      command: "op",
      args: ["read", reference],
      timeout: "20 seconds",
      env: { ...process.env, OP_LOAD_DESKTOP_APP_SETTINGS: "false" },
      maxOutputBytes: 16 * 1024,
    });
    const token = read.stdout.trim();
    if (read.code !== 0 || token === "") {
      return yield* new ForkBotHubBearerError({
        exitCode: read.code === null ? null : Number(read.code),
      });
    }
    yield* Ref.set(bearer, { reference, token });
    return token;
  });

  const post = Effect.fn("ForkBotHubReporter.post")(function* (body: ForkBotRunPost) {
    const settings = yield* serverSettings.getSettings;
    const base = settings.forkBotHubUrl.replace(/\/+$/, "");
    if (base === "" || settings.forkBotHubBearer === "") return;
    const token = yield* readBearer(settings.forkBotHubBearer);
    const response = yield* http
      .execute(
        HttpClientRequest.post(`${base}/ingest/run`).pipe(
          HttpClientRequest.setHeader("Authorization", `Bearer ${token}`),
          HttpClientRequest.bodyJsonUnsafe(body),
        ),
      )
      .pipe(Effect.timeout("15 seconds"));
    if (response.status === 401 || response.status === 403) yield* Ref.set(bearer, null);
    yield* HttpClientResponse.filterStatusOk(response);
  });

  const report = Effect.fn("ForkBotHubReporter.report")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly finished: boolean;
    }) {
      const { thread, runs } = yield* projections.getThreadRecords(input.threadId, ["runs"]);
      const run = runs.find((candidate) => candidate.id === input.runId);
      if (!thread.botId || run === undefined) return;
      const { messages } = yield* projections.getThreadRecords(input.threadId, ["messages"], {
        messageIds: [run.userMessageId],
      });
      const message = messages.find((candidate) => candidate.id === run.userMessageId);
      const body = forkBotRunPost({
        botId: thread.botId,
        run,
        trigger: message === undefined ? "user" : forkBotRunTrigger(message),
        finished: input.finished,
      });
      if (body !== null) yield* post(body);
    },
    (effect, input) =>
      effect.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("bots: hub run post failed", {
              threadId: input.threadId,
              runId: input.runId,
              // Failures carry a status or an exit code, never the bearer.
              cause: Cause.pretty(cause),
            }),
        ),
      ),
  );

  const worker = yield* makeDrainableWorker(report);
  // A run's provider turns update often, a steer can start another, and an ended run can update
  // again; post each start and finish once.
  // ponytail: forgets the oldest runs past the cap, so a very long run could post twice.
  const once = () => {
    const seen = new Set<string>();
    return (runId: RunId) => {
      if (seen.has(runId)) return false;
      seen.add(runId);
      if (seen.size > 1_000) seen.delete(seen.values().next().value!);
      return true;
    };
  };
  const firstStart = once();
  const firstFinish = once();

  const start: ForkBotHubReporter["Service"]["start"] = () =>
    forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) => {
        if (
          event.type === "provider-turn.updated" &&
          event.payload.status === "running" &&
          event.payload.runAttemptId !== null &&
          event.runId !== undefined &&
          firstStart(event.runId)
        ) {
          return worker.enqueue({ threadId: event.threadId, runId: event.runId, finished: false });
        }
        if (
          event.type === "run.updated" &&
          FINISHED[event.payload.status] !== undefined &&
          firstFinish(event.payload.id)
        ) {
          return worker.enqueue({
            threadId: event.threadId,
            runId: event.payload.id,
            finished: true,
          });
        }
        return Effect.void;
      }).pipe(
        Effect.catchCause((cause) => Effect.logWarning("bots: hub event stream failed", { cause })),
      ),
    );

  return ForkBotHubReporter.of({ start, drain: worker.drain });
});

export const layer = Layer.effect(ForkBotHubReporter, make);
