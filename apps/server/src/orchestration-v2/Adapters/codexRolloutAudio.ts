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

export const watchRolloutAudio = Effect.fn("watchRolloutAudio")(function* (
  fileSystem: FileSystem.FileSystem,
  path: string,
) {
  const size = fileSystem.stat(path).pipe(
    Effect.map((info) => Number(info.size)),
    Effect.orElseSucceed(() => 0),
  );
  let offset = yield* size;
  return Effect.gen(function* () {
    const from = offset;
    offset = yield* size;
    if (offset <= from) return false;
    return yield* fileSystem.stream(path, { offset: from, bytesToRead: offset - from }).pipe(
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
      Effect.orElseSucceed(() => false),
    );
  });
});
