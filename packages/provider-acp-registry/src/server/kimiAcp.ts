import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as HostProcess from "@t3tools/shared/HostProcess";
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
    error: Schema.optional(
      Schema.Struct({
        code: Schema.optional(Schema.String),
        name: Schema.optional(Schema.NullOr(Schema.String)),
        message: Schema.optional(Schema.String),
        details: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              statusCode: Schema.optional(Schema.NullOr(Schema.Number)),
            }),
          ),
        ),
        retryable: Schema.optional(Schema.Boolean),
      }),
    ),
  }),
);
const decodeTurnEnded = Schema.decodeUnknownOption(KimiTurnEnded);
type KimiTurnEnded = typeof KimiTurnEnded.Type;

class KimiTurnNotEnded extends Schema.TaggedError<KimiTurnNotEnded>()("KimiTurnNotEnded", {}) {}

const noOutcome = (_result: EffectAcpSchema.PromptResponse) =>
  Effect.succeed<OrchestrationV2ProviderFailure | undefined>(undefined);

const KIMI_USAGE_LIMIT_NAME = /(?:QuotaExhausted|RateLimit)/i;
const KIMI_USAGE_LIMIT_MESSAGE =
  /\b(?:reached your (?:\S+\s+)?usage limit|usage limit(?: reached| exceeded)?|quota(?: has been)? exhausted|rate limit(?:ed| exceeded)?)\b/i;

export function isKimiUsageLimitMessage(message: string | undefined): boolean {
  return typeof message === "string" && KIMI_USAGE_LIMIT_MESSAGE.test(message);
}

// Kimi records 5-hour quota exhaustion as provider.api_error with 429 and APIProviderQuotaExhaustedError.
function isKimiUsageLimitError(error: KimiTurnEnded["error"]): boolean {
  if (error === undefined) return false;
  if (error.code === "provider.rate_limit" || error.code === "provider.quota_exhausted") {
    return true;
  }
  if (error.details?.statusCode === 429) return true;
  if (error.details?.statusCode === 402) return false;
  if (typeof error.name === "string" && KIMI_USAGE_LIMIT_NAME.test(error.name)) return true;
  return isKimiUsageLimitMessage(error.message);
}

function turnFailure(ended: KimiTurnEnded): OrchestrationV2ProviderFailure | undefined {
  if (ended.reason !== "failed") return undefined;
  const code = ended.error?.code;
  return makeProviderFailure({
    message: ended.error?.message ?? "Kimi stopped this turn because of an error.",
    code: code ?? null,
    class: isKimiUsageLimitError(ended.error)
      ? "usage_limit"
      : code === "provider.connection_error"
        ? "transport_error"
        : "provider_error",
    retryable: ended.error?.retryable ?? null,
  });
}

/**
 * Kimi Code (2.5.3, 2.6.1) answers a failed turn with `end_turn` and no error. Its main
 * agent's `wire.jsonl` records the real outcome, so the check reads the `turn.ended`
 * this prompt appended.
 */
export const makeKimiPromptOutcomeWatch = Effect.fn("KimiTurnOutcome.make")(function* (
  configuredHome: string | undefined,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sessionsDirectory = path.join(
    configuredHome || path.join(yield* HostProcess.HomeDirectory, ".kimi-code"),
    "sessions",
  );

  return Effect.fn("KimiTurnOutcome.watch")(function* (sessionId: string) {
    if (!NATIVE_SESSION_ID.test(sessionId)) return noOutcome;
    const wirePath = (workspace: string) =>
      path.join(sessionsDirectory, workspace, sessionId, "agents", "main", "wire.jsonl");
    const findWire = fileSystem.readDirectory(sessionsDirectory).pipe(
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
            if (!line.includes('"turn.ended"')) continue;
            const record = decodeTurnEnded(line);
            if (Option.isSome(record)) ended = record.value;
          }
          if (ended === undefined) return yield* new KimiTurnNotEnded();
          return ended;
        }),
      );
      // Kimi writes `turn.ended` on a microtask after it answers the prompt.
      return yield* readAppended.pipe(
        Effect.retry({
          times: 40,
          schedule: Schedule.spaced("50 millis"),
          while: (error) => error._tag === "KimiTurnNotEnded",
        }),
        Effect.map(turnFailure),
        Effect.catch(() =>
          Effect.logWarning("Kimi's session log has no outcome for this turn.").pipe(
            Effect.as(undefined),
          ),
        ),
      );
    });
  });
});
