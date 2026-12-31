import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/compat";

const NATIVE_SESSION_ID = /^[\w-]+$/;
const READ_CHUNK_BYTES = 65_536;

const KimiTurnEnded = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.Literal("turn.ended"),
    agentId: Schema.Literal("main"),
    reason: Schema.String,
    replyModel: Schema.optional(
      Schema.Struct({
        model: Schema.optional(Schema.String),
      }),
    ),
    error: Schema.optional(
      Schema.Struct({
        code: Schema.optional(Schema.String),
        message: Schema.optional(Schema.String),
        retryable: Schema.optional(Schema.Boolean),
      }),
    ),
  }),
);
const decodeTurnEnded = Schema.decodeUnknownOption(KimiTurnEnded);
type KimiTurnEnded = typeof KimiTurnEnded.Type;

const KimiUsageRecord = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.Literal("usage.record"),
    agentId: Schema.Literal("main"),
    model: Schema.optional(Schema.String),
  }),
);
const decodeUsageRecord = Schema.decodeUnknownOption(KimiUsageRecord);

class KimiTurnNotEnded extends Schema.TaggedError<KimiTurnNotEnded>()("KimiTurnNotEnded", {}) {}

const noOutcome = (_result: EffectAcpSchema.PromptResponse) =>
  Effect.succeed<OrchestrationV2ProviderFailure | undefined>(undefined);

function trimNonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

function resolveExecutedModel(
  replyModel: string | undefined,
  usageModel: string | undefined,
): string | undefined {
  const reply = trimNonEmpty(replyModel);
  if (reply === undefined) return undefined;
  const usage = trimNonEmpty(usageModel);
  if (usage !== undefined && (usage === reply || usage.endsWith(`/${reply}`))) {
    return usage;
  }
  return reply;
}

function turnFailure(ended: KimiTurnEnded): OrchestrationV2ProviderFailure | undefined {
  if (ended.reason !== "failed") return undefined;
  const code = ended.error?.code;
  return makeProviderFailure({
    message: ended.error?.message ?? "Kimi stopped this turn because of an error.",
    code: code ?? null,
    class:
      code === "provider.rate_limit"
        ? "usage_limit"
        : code === "provider.connection_error"
          ? "transport_error"
          : "provider_error",
    retryable: ended.error?.retryable ?? null,
  });
}

/**
 * Kimi Code (2.5.3, 2.6.1, 2.12.0) answers a failed turn with `end_turn` and no error. Its main
 * agent's `wire.jsonl` records both the real outcome and the model that replied (`usage.record`
 * and `turn.ended.replyModel`, sampled on 2.12.0), so the tracker reads both from the lines
 * appended during the prompt without a second disk read.
 */
export const makeKimiPromptTracker = Effect.fn("KimiTurnOutcome.make")(function* (
  configuredHome: string | undefined,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sessionsDirectory = path.join(
    configuredHome || path.join(yield* HostProcess.HomeDirectory, ".kimi-code"),
    "sessions",
  );
  const latestBySession = new Map<
    string,
    { readonly token: number; readonly model: string | undefined }
  >();
  let nextToken = 0;

  const watchPromptOutcome = Effect.fn("KimiTurnOutcome.watch")(function* (sessionId: string) {
    if (!NATIVE_SESSION_ID.test(sessionId)) return noOutcome;
    const token = ++nextToken;
    latestBySession.set(sessionId, { token, model: undefined });

    const wirePath = (workspace: string) =>
      path.join(sessionsDirectory, workspace, sessionId, "agents", "main", "wire.jsonl");
    const findWire = fileSystem.readDirectoryEntries(sessionsDirectory).pipe(
      Effect.map(directoryCandidateNames),
      Effect.flatMap((workspaces) =>
        Effect.findFirst(workspaces, (workspace) => fileSystem.exists(wirePath(workspace))),
      ),
      Effect.map(Option.map(wirePath)),
      Effect.orElseSucceed(() => Option.none<string>()),
    );
    const before = yield* findWire;
    const startOffset = Option.isSome(before)
      ? yield* fileSystem.stat(before.value).pipe(
          Effect.map((info) => info.size),
          Effect.orElseSucceed(() => 0n),
        )
      : 0n;

    return Effect.fn("KimiTurnOutcome.check")(function* (result: EffectAcpSchema.PromptResponse) {
      if (result.stopReason !== "end_turn") return undefined;
      // A new session's log can first appear with its first prompt.
      const wire = Option.isSome(before) ? before : yield* findWire;
      if (Option.isNone(wire)) return undefined;
      let offset = startOffset;
      let ended: KimiTurnEnded | undefined;
      let latestUsageModel: string | undefined;
      let turnUsageModel: string | undefined;
      // Each poll decodes only the complete lines appended since the last one.
      const readAppended = Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fileSystem.open(wire.value, { flag: "r" });
          const chunks: Array<Uint8Array> = [];
          let position = offset;
          while (true) {
            const chunk = yield* file.readAlloc(READ_CHUNK_BYTES, { position });
            if (Option.isNone(chunk) || chunk.value.length === 0) break;
            chunks.push(chunk.value);
            position += BigInt(chunk.value.length);
          }
          const bytes = Buffer.concat(chunks);
          const complete = bytes.lastIndexOf(0x0a) + 1;
          offset += BigInt(complete);
          for (const line of bytes.subarray(0, complete).toString("utf8").split("\n")) {
            if (line.includes('"usage.record"')) {
              const usage = decodeUsageRecord(line);
              if (Option.isSome(usage)) {
                const model = trimNonEmpty(usage.value.model);
                if (model !== undefined) latestUsageModel = model;
              }
              continue;
            }
            if (!line.includes('"turn.ended"')) continue;
            const record = decodeTurnEnded(line);
            if (Option.isSome(record)) {
              ended = record.value;
              turnUsageModel = latestUsageModel;
            }
          }
          if (ended === undefined) return yield* new KimiTurnNotEnded();
          return { ended, usageModel: turnUsageModel };
        }),
      );
      // Kimi writes `turn.ended` on a microtask after it answers the prompt.
      return yield* readAppended.pipe(
        Effect.retry({
          times: 40,
          schedule: Schedule.spaced("50 millis"),
          while: (error) => error._tag === "KimiTurnNotEnded",
        }),
        Effect.map(({ ended, usageModel }) => {
          const failure = turnFailure(ended);
          if (ended.reason === "completed" && latestBySession.get(sessionId)?.token === token) {
            latestBySession.set(sessionId, {
              token,
              model: resolveExecutedModel(ended.replyModel?.model, usageModel),
            });
          }
          return failure;
        }),
        Effect.catch(() =>
          Effect.logWarning("Kimi's session log has no outcome for this turn.").pipe(
            Effect.as(undefined),
          ),
        ),
      );
    });
  });

  // Infallible and zero-I/O: AcpAdapter calls flavor.executedModel without a timeout or catch.
  const executedModel = (sessionId: string): Effect.Effect<string | undefined> =>
    Effect.sync(() => {
      const entry = latestBySession.get(sessionId);
      if (entry?.model === undefined) return undefined;
      latestBySession.delete(sessionId);
      return entry.model;
    });

  return { watchPromptOutcome, executedModel };
});
