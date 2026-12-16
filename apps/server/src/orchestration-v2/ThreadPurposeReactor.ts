import {
  CommandId,
  ProviderInstanceId,
  isProviderNativeSubagentThread,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ServerConfig } from "../config.ts";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Equal from "effect/Equal";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { forkParked } from "../serverActivation.ts";
import type { PurposeClassifier } from "../textGeneration/TextGenerators.ts";
import { evaluateThreadPurpose } from "../textGeneration/ThreadPurpose.ts";
import { OrchestratorV2 } from "./Orchestrator.ts";

type Completed = { threadId: ThreadId; runId: RunId };

const update = Effect.fn("ThreadPurposeReactor.update")(function* (
  { threadId, runId }: Completed,
  target: { id: ProviderInstanceId | { port: number }; model: string },
  classifier: PurposeClassifier | undefined,
) {
  const engine = yield* OrchestratorV2;
  const { thread, runs } = yield* engine.getThreadRecords(threadId, ["runs"], {
    latestRunLimit: 6,
  });
  if (thread.deletedAt || thread.archivedAt || isProviderNativeSubagentThread(thread)) return;
  if (thread.purpose && !classifier) return;
  const completed = runs.filter((run) => run.status === "completed");
  const latest = completed.at(-1);
  if (latest?.id !== runId) return;
  const { messages } = yield* engine.getThreadRecords(threadId, ["messages"], {
    messageRoles: ["user"],
    messageRunIds: completed.map((run) => run.id),
  });
  const turns = completed.flatMap((run) => {
    const question = messages.find((m) => m.id === run.userMessageId);
    if (
      !question ||
      question.notification ||
      question.idleCompaction ||
      question.workflowScript ||
      question.scheduledTaskId ||
      question.senderThreadId ||
      question.delegatedCompletion ||
      !question.text.trim()
    )
      return [];
    return [{ id: run.id, user: question.text.slice(0, 1200) }];
  });
  if (turns.at(-1)?.id !== runId) return;
  const value = yield* evaluateThreadPurpose(
    target,
    thread.purpose,
    turns.map((turn) => turn.user),
    classifier,
  );
  if (!value) return;
  const current = yield* engine.getThreadRecords(threadId, ["runs"], { latestRunLimit: 6 });
  if (
    current.thread.deletedAt ||
    current.thread.archivedAt ||
    current.runs.findLast((run) => run.status === "completed")?.id !== runId ||
    !Equal.equals(current.thread.purpose, thread.purpose)
  )
    return;
  yield* engine.dispatch({
    type: "thread.metadata.update",
    threadId,
    commandId: CommandId.make("purpose:" + runId),
    purpose: { type: "agent", value, messageId: latest.userMessageId },
  });
});

const desktopTarget = Effect.gen(function* () {
  const config = yield* ServerConfig;
  if (config.mode !== "desktop" || config.devUrl) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const schema = Schema.fromJsonString(
    Schema.Struct({
      port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
      model: Schema.NonEmptyString,
      jevGenerator: Schema.optional(ProviderInstanceId),
      jevSocket: Schema.optional(Schema.Boolean),
    }),
  );
  const settings = yield* fs.readFileString(path.join(config.baseDir, "thread-purpose.json")).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(schema)),
    Effect.orElseSucceed(() => undefined),
  );
  if (!settings) return;
  return {
    id: { port: settings.port },
    model: settings.model,
    classifier: settings.jevSocket
      ? { socketPath: path.join(config.baseDir, "purpose-jev.sock") }
      : settings.jevGenerator,
  };
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const id = yield* Config.String("T3CODE_THREAD_PURPOSE_GENERATOR").pipe(
      Config.withDefault(""),
      Effect.map(Schema.decodeUnknownOption(ProviderInstanceId)),
      Effect.orDie,
    );
    const desktop = id._tag === "None" ? yield* desktopTarget : undefined;
    const model = yield* Config.String("T3CODE_THREAD_PURPOSE_MODEL").pipe(
      Config.withDefault("Qwen4-35B-A3B-UD-Q6_K"),
      Effect.orDie,
    );
    const target = id._tag === "Some" ? { id: id.value, model } : desktop;
    if (!target) return;
    const classifier = yield* Config.String("T3CODE_THREAD_PURPOSE_JEV_GENERATOR").pipe(
      Config.withDefault(""),
      Effect.map(Schema.decodeUnknownOption(ProviderInstanceId)),
      Effect.orDie,
    );
    // Environment-based connections are scoped to individual threads.
    const optedIn = new Set(
      (yield* Config.String("T3CODE_THREAD_PURPOSE_JEV_THREADS").pipe(
        Config.withDefault(""),
        Effect.orDie,
      ))
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean),
    );
    const engine = yield* OrchestratorV2;
    // Keep only identifiers queued while the local model is loading, never the domain event stream.
    const queue = yield* Queue.sliding<Completed>(128);
    const seen = new Set<RunId>();
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) => {
        if (
          event.type !== "run.updated" ||
          event.payload.status !== "completed" ||
          seen.has(event.payload.id)
        )
          return Effect.void;
        if (seen.size >= 512) seen.delete(seen.values().next().value!);
        seen.add(event.payload.id);
        return Queue.offer(queue, { threadId: event.threadId, runId: event.payload.id });
      }),
    );
    yield* forkParked(
      Queue.take(queue).pipe(
        Effect.flatMap((job) =>
          update(
            job,
            target,
            classifier._tag === "Some" && optedIn.has(job.threadId)
              ? classifier.value
              : desktop?.classifier,
          ).pipe(
            Effect.timeout("2 minutes"),
            Effect.catchCause(() =>
              Effect.logWarning("Thread purpose evaluation failed; retaining the previous card."),
            ),
          ),
        ),
        Effect.forever,
      ),
    );
  }),
);
