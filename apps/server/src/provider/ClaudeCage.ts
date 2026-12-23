import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";

import { createTranscriptJsonReader } from "../project/AgentSessionJson.ts";

const uuid = Schema.String.check(Schema.isUUID());
const decodeList = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      config_path: Schema.String,
      status: Schema.Literal("completed"),
      data: Schema.Struct({
        body: Schema.Struct({
          sessions: Schema.Array(
            Schema.Struct({
              id: uuid,
            }),
          ),
        }),
      }),
    }),
  ),
);
const decodeRecord = Schema.decodeUnknownOption(Schema.Struct({ id: uuid, cli_id: uuid }));
const decodeResult = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      status: Schema.Literal("completed"),
      data: Schema.Struct({ body: Schema.Struct({ ok: Schema.Literal(true) }) }),
    }),
  ),
);

// Cage 0.2.6 only stores the Claude ID in the local record. Skip turns and nested
// execution IDs when matching the top-level session.
const readNativeId = Effect.fn("ClaudeCage.readNativeId")(function* (file: string, id: string) {
  const fs = yield* FileSystem.FileSystem;
  const reader = createTranscriptJsonReader(
    () => {},
    (path) =>
      path.length === 0 || (path.length === 1 && (path[0] === "id" || path[0] === "cli_id")),
  );
  const parse = <A>(read: () => A) =>
    Effect.try({ try: read, catch: () => "Invalid Cage session record" as const });
  yield* fs.stream(file).pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) => parse(() => reader.write(chunk))),
  );
  const record = decodeRecord(yield* parse(reader.finish));
  return Option.isSome(record) && record.value.id === id ? record.value.cli_id : undefined;
});

const request = Effect.fn("ClaudeCage.request")(function* (
  binary: string,
  env: NodeJS.ProcessEnv,
  method: string,
  suffix: string,
) {
  const result = yield* spawnAndCollect(
    binary,
    ChildProcess.make(binary, ["agent", "request", method, `/api/cli/sessions${suffix}`], {
      stdin: "ignore",
      env,
      extendEnv: false,
    }),
    { maxStdoutBytes: 4 * 1024 * 1024 },
  ).pipe(Effect.scoped, Effect.timeout("10 seconds"));
  if (result.code !== 0) return yield* Effect.fail("Cage request failed");
  return result.stdout;
});

// The user explicitly chose to close this session. Never retry a destructive request.
export const archiveCageSession = Effect.fn("ClaudeCage.archiveSession")(function* (
  binary: string,
  env: NodeJS.ProcessEnv,
  nativeId: string,
) {
  const path = yield* Path.Path;
  const list = yield* decodeList(yield* request(binary, env, "GET", ""));
  const directory = path.join(path.dirname(list.config_path), "mobile-cli-sessions");
  let target: string | undefined;
  for (const { id } of list.data.body.sessions) {
    // An unreadable record could be a second match. Refuse to guess.
    const found = yield* readNativeId(path.join(directory, id + ".json"), id);
    if (!found) return false;
    if (found !== nativeId) continue;
    if (target) return false;
    target = id;
  }
  if (!target) return false;
  yield* decodeResult(yield* request(binary, env, "POST", `/${target}/archive`));
  return true;
});
