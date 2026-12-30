import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const RolloutLine = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({
      type: Schema.Literal("turn_context"),
      payload: Schema.Struct({ turn_id: Schema.String, model: Schema.String }),
    }),
    Schema.Struct({
      type: Schema.Literal("event_msg"),
      payload: Schema.Union([
        Schema.Struct({
          type: Schema.Literal("task_started"),
          turn_id: Schema.String,
          // Codex does not know the window of every model.
          model_context_window: Schema.optional(Schema.NullOr(Schema.Number)),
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
  let previous: { readonly turn_id: string; readonly model: string } | undefined;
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
    if (selectedWindow === undefined) {
      if (
        line.type !== "event_msg" ||
        line.payload.type !== "task_started" ||
        line.payload.turn_id !== turnId
      )
        continue;
      if (line.payload.model_context_window == null) return undefined;
      selectedWindow = line.payload.model_context_window;
    } else if (line.type === "turn_context") {
      // Written only once a turn passes its opening compaction, so it names the model that ran last.
      previous ??= line.payload;
      if (previous.model === selectedModel) return undefined;
    } else if (line.payload.type === "token_count") {
      usedTokens ??= line.payload.info.last_token_usage.total_tokens;
      if (usedTokens < selectedWindow) return undefined;
    } else if (line.payload.turn_id === previous?.turn_id) {
      previousWindow = line.payload.model_context_window ?? 0;
      if (previousWindow <= selectedWindow) return undefined;
    }
    if (previous !== undefined && previousWindow !== undefined && usedTokens !== undefined)
      return previous.model;
  }
  return undefined;
}
