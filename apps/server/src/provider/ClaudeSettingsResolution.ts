// oxlint-disable effecttsgo/node-builtin-import -- the isolated settings process is an external runtime boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

import type { ResolvedSettings, ResolveSettingsOptions } from "@anthropic-ai/claude-agent-sdk";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class ClaudeSettingsResolveError extends Schema.TaggedError<ClaudeSettingsResolveError>()(
  "ClaudeSettingsResolveError",
  { cause: Schema.Defect() },
) {}

export type ClaudeResolvedSettings = Pick<ResolvedSettings, "effective" | "sources">;

export type ClaudeSettingsResolver = (
  options: ResolveSettingsOptions,
) => Effect.Effect<ClaudeResolvedSettings, ClaudeSettingsResolveError>;

const decodeResolvedSettings = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      effective: Schema.Record(Schema.String, Schema.Unknown),
      sources: Schema.Array(
        Schema.Struct({
          source: Schema.String,
          settings: Schema.Record(Schema.String, Schema.Unknown),
        }),
      ),
    }),
  ),
);

const WORKER_TIMEOUT_MS = 10_000;

/**
 * The Claude SDK's `resolveSettings`, run in a child process. The SDK reads user, project, local
 * and managed settings with synchronous calls whatever `settingSources` says, so one file that
 * stalls (an evicted iCloud file, a dead network mount) would stop the server's event loop. A
 * child that stalls is killed instead and the caller sees a failure.
 */
export const resolveClaudeSettingsInWorker: ClaudeSettingsResolver = Effect.fn(
  "resolveClaudeSettingsInWorker",
)(function* (options) {
  const executable = yield* HostProcess.ExecutablePath;
  const isExecutable = yield* HostProcess.IsExecutable;
  const environment = yield* HostProcess.Environment;
  // In a bundle import.meta.url is bin.mjs; development and tests use this source module.
  const entry = NodeURL.fileURLToPath(
    new URL(import.meta.url.endsWith(".ts") ? "../bin.ts" : "./bin.mjs", import.meta.url),
  );
  const stdout = yield* Effect.tryPromise({
    try: (signal) =>
      new Promise<string>((resolve, reject) => {
        const child = NodeChildProcess.execFile(
          executable,
          [...(isExecutable ? [] : [entry]), "__claude-settings"],
          {
            signal,
            timeout: WORKER_TIMEOUT_MS,
            killSignal: "SIGKILL",
            maxBuffer: 16 * 1024 * 1024,
            encoding: "utf8",
            windowsHide: true,
            env: { ...environment, ELECTRON_RUN_AS_NODE: "1" },
          },
          (error, output) => (error ? reject(error) : resolve(output)),
        );
        // A worker that died before reading its input must not take the server down with EPIPE.
        child.stdin?.on("error", () => undefined);
        child.stdin?.end(JSON.stringify(options));
      }),
    catch: (cause) => new ClaudeSettingsResolveError({ cause }),
  });
  const resolved = yield* decodeResolvedSettings(stdout).pipe(
    Effect.mapError((cause) => new ClaudeSettingsResolveError({ cause })),
  );
  return resolved as ClaudeResolvedSettings;
});
