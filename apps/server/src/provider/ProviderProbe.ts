// @effect-diagnostics nodeBuiltinImport:off -- probes release their SDK module graphs at process exit.
// @effect-diagnostics globalJsonInEffect:off globalTimersInEffect:off -- Node subprocess protocol and cancellation boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ClaudeAgentSdkQueryRunner } from "../orchestration-v2/Adapters/ClaudeAgentSdkQueryRunner.ts";
import type { ClaudeSettings } from "@t3tools/contracts";
import type { ResolveSettingsOptions } from "@anthropic-ai/claude-agent-sdk";
import type { probeCodexAppServerProviderInProcess } from "./CodexProvider.ts";

export type ProviderProbeRequest =
  | {
      readonly kind: "claude-capabilities";
      readonly settings: ClaudeSettings;
      readonly environment?: NodeJS.ProcessEnv | undefined;
      readonly cwd?: string | undefined;
      readonly includeStatus: boolean | "usageOnly";
    }
  | { readonly kind: "claude-settings"; readonly options: ResolveSettingsOptions }
  | {
      readonly kind: "codex-status";
      readonly input: Parameters<typeof probeCodexAppServerProviderInProcess>[0];
    };

export interface ProviderProbeInput {
  readonly request: ProviderProbeRequest;
  readonly electronRunAsNode?: string | undefined;
}

export const ProbeTimeout = Schema.TaggedStruct("TimeoutError", {
  message: Schema.optional(Schema.String),
}).pipe(
  Schema.decodeTo(
    Schema.instanceOf(Cause.TimeoutError),
    SchemaTransformation.transform({
      decode: ({ message }) => new Cause.TimeoutError(message),
      encode: (error) => ({ _tag: "TimeoutError" as const, message: error.message }),
    }),
  ),
);

export const providerProbeCauseCodec = <E>(error: Schema.Codec<E, unknown>) =>
  Schema.toCodecJson(Schema.Cause(error, Schema.Defect()));

// Mock services and query runners must remain in the isolate that owns them.
export const providerProbeInProcess = Effect.gen(function* () {
  return Boolean(
    HostProcess.Environment.defaultValue().VITEST ||
    (yield* HostProcess.Environment) !== HostProcess.Environment.defaultValue() ||
    (yield* HostProcess.Platform) !== HostProcess.Platform.defaultValue() ||
    (yield* HostProcess.WorkingDirectory) !== HostProcess.WorkingDirectory.defaultValue() ||
    (yield* HostProcess.HomeDirectory) !== HostProcess.HomeDirectory.defaultValue() ||
    (yield* Effect.serviceOption(ClaudeAgentSdkQueryRunner))._tag === "Some",
  );
});

export const runProviderProbe = Effect.fn("ProviderProbe.run")(function* <A, E>(
  request: ProviderProbeRequest,
  errorSchema: Schema.Codec<E, unknown>,
  transportError: (cause: unknown) => E,
) {
  const executable = yield* HostProcess.ExecutablePath;
  const isExecutable = yield* HostProcess.IsExecutable;
  const environment = yield* HostProcess.Environment;
  const entry = NodeURL.fileURLToPath(
    new URL(import.meta.url.endsWith(".ts") ? "../bin.ts" : "./bin.mjs", import.meta.url),
  );
  const response = yield* Effect.callback<
    { readonly ok: true; readonly value: A } | { readonly ok: false; readonly cause: unknown },
    E
  >((resume) => {
    const child = NodeChildProcess.spawn(
      executable,
      [...(isExecutable ? [] : [entry]), "__provider-probe"],
      { env: { ...environment, ELECTRON_RUN_AS_NODE: "1" }, windowsHide: true, stdio: "pipe" },
    );
    let output = "";
    let answered = false;
    let forceKill: ReturnType<typeof setTimeout> | undefined;
    const fail = (cause: unknown) => resume(Effect.fail(transportError(cause)));
    child.on("error", fail);
    child.stdin.on("error", fail);
    // SDK diagnostics must never share the result's JSON channel.
    child.stderr.on("data", (chunk: Buffer) => process.stderr.write(chunk));
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (answered) return;
      output += chunk;
      const end = output.indexOf("\n");
      if (end < 0) return;
      answered = true;
      try {
        resume(Effect.succeed(JSON.parse(output.slice(0, end))));
      } catch (cause) {
        fail(cause);
      }
    });
    child.on("close", (code, signal) => {
      if (forceKill) clearTimeout(forceKill);
      if (!answered) fail(new Error(`Provider probe exited without a result (${signal ?? code}).`));
    });
    child.stdin.end(
      JSON.stringify({
        request,
        electronRunAsNode: environment.ELECTRON_RUN_AS_NODE,
      } satisfies ProviderProbeInput),
    );
    return Effect.sync(() => {
      if (answered) return;
      child.kill();
      forceKill = setTimeout(() => child.kill("SIGKILL"), 2_000);
      forceKill.unref();
    });
  });
  if (response.ok) return response.value;
  const cause = yield* Schema.decodeUnknownEffect(providerProbeCauseCodec(errorSchema))(
    response.cause,
  ).pipe(Effect.mapError(transportError));
  return yield* Effect.failCause(cause);
});
