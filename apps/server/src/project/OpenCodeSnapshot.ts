// @effect-diagnostics-next-line nodeBuiltinImport:off -- The read-only SQLite worker returns its snapshot over Node IPC.
import * as NodeChildProcess from "node:child_process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { OpenCodeSessionDatabaseResult } from "./OpenCodeSessionDatabase.ts";

const OPENCODE_SNAPSHOT_TIMEOUT = Duration.seconds(15);

const OpenCodeSnapshot = Schema.Struct({
  sessions: Schema.Array(
    Schema.Struct({
      providerSessionId: Schema.String,
      directory: Schema.String,
      title: Schema.String,
      model: Schema.NullOr(Schema.String),
      createdAt: Schema.String,
      updatedAt: Schema.String,
      revision: Schema.String,
      omittedMessageCount: Schema.Number,
      messages: Schema.Array(
        Schema.Struct({
          role: Schema.Literals(["user", "assistant"]),
          text: Schema.String,
          createdAt: Schema.String,
        }),
      ),
    }),
  ),
  truncated: Schema.Boolean,
}) satisfies Schema.Codec<OpenCodeSessionDatabaseResult>;

const OpenCodeSnapshotReply = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    snapshot: OpenCodeSnapshot,
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    error: Schema.Struct({
      name: Schema.String,
      message: Schema.String,
      code: Schema.optionalKey(Schema.String),
      errcode: Schema.optionalKey(Schema.Number),
    }),
  }),
]);

const decodeSnapshotReply = Schema.decodeUnknownEffect(OpenCodeSnapshotReply);

class OpenCodeSnapshotError extends Schema.TaggedError<
  OpenCodeSnapshotError,
  { readonly brand: unique symbol }
>()("OpenCodeSnapshotError", { databasePath: Schema.String, cause: Schema.Defect() }) {
  override get message(): string {
    return `Could not read OpenCode sessions from ${this.databasePath}.`;
  }
}

function workerErrorToCause(error: {
  readonly name: string;
  readonly message: string;
  readonly code?: string;
  readonly errcode?: number;
}): Error {
  const cause = new Error(error.message.slice(0, 512));
  cause.name = error.name || "Error";
  if (error.code !== undefined) {
    (cause as Error & { code?: string }).code = error.code;
  }
  if (error.errcode !== undefined) {
    (cause as Error & { errcode?: number }).errcode = error.errcode;
  }
  return cause;
}

export const readOpenCodeSnapshot = Effect.fn("OpenCodeSnapshot.read")(function* (
  databasePath: string,
  timeout: Duration.Input = OPENCODE_SNAPSHOT_TIMEOUT,
) {
  const path = yield* Path.Path;
  const executable = yield* HostProcess.ExecutablePath;
  const environment = yield* HostProcess.Environment;
  const entry = (yield* HostProcess.IsExecutable)
    ? []
    : [
        yield* path.fromFileUrl(
          new URL(import.meta.url.endsWith(".ts") ? "../bin.ts" : "./bin.mjs", import.meta.url),
        ),
      ];
  const rawReply = yield* Effect.tryPromise({
    try: (signal) =>
      new Promise<unknown>((resolve, reject) => {
        const child = NodeChildProcess.spawn(
          executable,
          [...entry, "__opencode-snapshot", databasePath],
          {
            env: { ...environment, ELECTRON_RUN_AS_NODE: "1" },
            serialization: "advanced",
            signal,
            stdio: ["ignore", "ignore", "ignore", "ipc"],
            windowsHide: true,
          },
        );
        child.once("message", resolve);
        child.once("error", reject);
        child.once("close", (code, signal) =>
          reject(
            new Error(
              `OpenCode snapshot worker exited before returning a result (${code ?? signal}).`,
            ),
          ),
        );
      }),
    catch: (cause) => new OpenCodeSnapshotError({ databasePath, cause }),
  }).pipe(
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () =>
        Effect.fail(
          new OpenCodeSnapshotError({
            databasePath,
            cause: new Error("OpenCode snapshot worker timed out."),
          }),
        ),
    }),
  );
  const reply = yield* decodeSnapshotReply(rawReply).pipe(
    Effect.mapError((cause) => new OpenCodeSnapshotError({ databasePath, cause })),
  );
  if (!reply.ok) {
    return yield* new OpenCodeSnapshotError({
      databasePath,
      cause: workerErrorToCause(reply.error),
    });
  }
  return reply.snapshot;
});
