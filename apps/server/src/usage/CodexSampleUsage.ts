import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { ServerConfig } from "../config.ts";

// Instance IDs differ only by case on case-insensitive volumes, so name folders by hex bytes.
export const instanceDirectory = (
  path: Pick<Path.Path, "join">,
  stateDir: string,
  instanceId: string,
) =>
  path.join(
    stateDir,
    "usage",
    "codex-samples",
    Array.from(new TextEncoder().encode(instanceId), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join(""),
  );

const Tokens = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const SampleInputUsage = Schema.Struct({
  inputTokens: Schema.optional(Schema.NullOr(Tokens)),
  cachedInputTokens: Schema.optional(Schema.NullOr(Tokens)),
});
const SampleUsage = Schema.Struct({
  ...SampleInputUsage.fields,
  responseId: Schema.optional(Schema.String),
  outputTokens: Schema.optional(Schema.NullOr(Tokens)),
});
const decodeInputUsage = Schema.decodeUnknownOption(SampleInputUsage);
const decodeUsage = Schema.decodeUnknownEffect(SampleUsage);

export function uncachedInputTokens(response: unknown): number | undefined {
  const usage = Option.getOrUndefined(decodeInputUsage(response));
  if (
    usage?.inputTokens == null ||
    usage.cachedInputTokens == null ||
    usage.cachedInputTokens > usage.inputTokens
  ) {
    return undefined;
  }
  return usage.inputTokens - usage.cachedInputTokens;
}

export class CodexSampleUsageWriteError extends Schema.TaggedError<CodexSampleUsageWriteError>()(
  "CodexSampleUsageWriteError",
  {
    stage: Schema.Literals(["usage.decode", "usage.mkdir", "usage.append"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to record Codex sample usage (${this.stage}).`;
  }
}

interface Sample {
  readonly instanceId: ProviderInstanceId;
  readonly nativeThreadId: string;
  readonly nativeTurnId: string;
  readonly model: string;
  readonly serviceTier: string | undefined;
  readonly response: unknown;
}

export class CodexSampleUsage extends Context.Service<
  CodexSampleUsage,
  { readonly record: (sample: Sample) => Effect.Effect<void, CodexSampleUsageWriteError> }
>()("t3/usage/CodexSampleUsage") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig;
  const record = Effect.fn("CodexSampleUsage.record")(function* (sample: Sample) {
    const directory = instanceDirectory(path, config.stateDir, sample.instanceId);
    const usage = yield* decodeUsage(sample.response).pipe(
      Effect.mapError((cause) => new CodexSampleUsageWriteError({ stage: "usage.decode", cause })),
    );
    // Older servers omit usage; some providers cannot return token counts.
    if (
      !usage.responseId ||
      usage.inputTokens == null ||
      usage.cachedInputTokens == null ||
      usage.outputTokens == null
    )
      return;
    if (usage.cachedInputTokens > usage.inputTokens) {
      return yield* new CodexSampleUsageWriteError({ stage: "usage.decode" });
    }
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    // thread/sample is ephemeral. Keep its receipts in T3's state, using the native response ID
    // so the scanner also deduplicates a future Codex rollout containing this request.
    const lines = [
      { type: "session_meta", payload: { id: sample.nativeThreadId } },
      { type: "turn_context", payload: { model: sample.model, turn_id: sample.nativeTurnId } },
      {
        type: "event_msg",
        payload: {
          type: "thread_settings_applied",
          thread_settings: { service_tier: sample.serviceTier ?? null },
        },
      },
      {
        type: "token_usage_record",
        timestamp,
        payload: {
          response_id: usage.responseId,
          usage: {
            input_tokens: usage.inputTokens,
            cached_input_tokens: usage.cachedInputTokens,
            output_tokens: usage.outputTokens,
          },
        },
      },
    ];
    yield* fs
      .makeDirectory(directory, { recursive: true })
      .pipe(
        Effect.mapError((cause) => new CodexSampleUsageWriteError({ stage: "usage.mkdir", cause })),
      );
    yield* fs
      .writeFileString(
        path.join(directory, `${encodeURIComponent(sample.nativeThreadId)}.jsonl`),
        `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
        { flag: "a" },
      )
      .pipe(
        Effect.mapError(
          (cause) => new CodexSampleUsageWriteError({ stage: "usage.append", cause }),
        ),
      );
  });
  return CodexSampleUsage.of({ record });
});

export const layer = Layer.effect(CodexSampleUsage, make);
