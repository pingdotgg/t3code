import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const RolloutLine = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({
      type: Schema.Literal("turn_context"),
      payload: Schema.Struct({ model: Schema.String }),
    }),
    Schema.Struct({
      type: Schema.Literal("event_msg"),
      payload: Schema.Union([
        Schema.Struct({
          type: Schema.Literal("task_started"),
          turn_id: Schema.String,
          model_context_window: Schema.Number,
        }),
        Schema.Struct({
          type: Schema.Literal("token_count"),
          info: Schema.Struct({
            last_token_usage: Schema.Struct({ total_tokens: Schema.Number }),
          }),
        }),
      ]),
    }),
  ]),
);
const decodeRolloutLine = Schema.decodeUnknownOption(RolloutLine);
const RELEVANT_LINE = /"(?:turn_context|task_started|token_count)"/;

/**
 * The model Codex compacted on when `turnId` failed in its opening compaction, if that was the
 * model used before it. The error never says. Codex picks the previous model only when its window
 * is larger and the history no longer fits the selected one; otherwise the selected model compacts
 * for itself (`maybe_run_previous_model_inline_compact`). `rollout` may start mid-line.
 */
export function codexPreviousCompactionModel(
  rollout: string,
  turnId: string,
  selectedModel: string,
): string | undefined {
  let selectedWindow: number | undefined;
  let previousModel: string | undefined;
  let previousWindow: number | undefined;
  let usedTokens: number | undefined;
  let end = rollout.length;
  while (end > 0) {
    const start = rollout.lastIndexOf("\n", end - 1) + 1;
    const text = rollout.slice(start, end);
    end = start - 1;
    if (!RELEVANT_LINE.test(text)) continue;
    const line = Option.getOrUndefined(decodeRolloutLine(text));
    if (line === undefined) continue;
    if (line.type === "turn_context") {
      // Written only once a turn passes its opening compaction, so it names the model that ran last.
      if (selectedWindow !== undefined) previousModel ??= line.payload.model;
    } else if (line.payload.type === "token_count") {
      if (selectedWindow !== undefined)
        usedTokens ??= line.payload.info.last_token_usage.total_tokens;
    } else if (selectedWindow !== undefined) {
      if (previousModel !== undefined) previousWindow ??= line.payload.model_context_window;
    } else if (line.payload.turn_id === turnId) {
      selectedWindow = line.payload.model_context_window;
    }
    if (
      selectedWindow !== undefined &&
      previousModel !== undefined &&
      previousWindow !== undefined &&
      usedTokens !== undefined
    )
      return previousModel !== selectedModel &&
        previousWindow > selectedWindow &&
        usedTokens >= selectedWindow
        ? previousModel
        : undefined;
  }
  return undefined;
}
