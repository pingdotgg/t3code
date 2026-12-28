import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const decodeToolOutput = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("response_item"),
      payload: Schema.Struct({
        type: Schema.Literals(["function_call_output", "custom_tool_call_output"]),
        output: Schema.Array(Schema.Struct({ type: Schema.String })),
      }),
    }),
  ),
);

// Codex's app-server reports tool items without their audio; only its session file shows it.
export const rolloutHasToolAudio = Effect.fn("codexRolloutAudio.rolloutHasToolAudio")(function* (
  fileSystem: FileSystem.FileSystem,
  path: string,
  from: number,
  to: number,
) {
  return yield* fileSystem.stream(path, { offset: from, bytesToRead: to - from }).pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.filter((line) => line.includes('"input_audio"')),
    Stream.map((line) => decodeToolOutput(line)),
    Stream.filter(
      (item) =>
        Option.isSome(item) &&
        item.value.payload.output.some((content) => content.type === "input_audio"),
    ),
    Stream.runHead,
    Effect.map(Option.isSome),
  );
});
