import type { FxSettings } from "../settings.ts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";

import {
  AUTH_PROBE_TIMEOUT_MS,
  type CommandResult,
  nonEmptyTrimmed,
  resolveProviderProbeTimeoutMs,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import { FX_DEFAULT_MODEL_SLUG } from "./acpSupport.ts";

export const fxBackendEnv = (
  environment: NodeJS.ProcessEnv,
  backend: string,
): NodeJS.ProcessEnv => ({
  ...environment,
  FX_PROVIDER: backend,
  FX_MODEL: FX_DEFAULT_MODEL_SLUG,
});

export const normalizeFxBackendStatus = (
  backend: string,
  auth: string | undefined,
  team: string | null | undefined,
) => {
  const method = nonEmptyTrimmed(auth);
  return {
    signedIn: method === undefined ? undefined : method !== "missing",
    team: backend === "gateway" ? nonEmptyTrimmed(team ?? undefined) : undefined,
  };
};

export const runFxCli = Effect.fn("runFxCli")(function* (
  settings: FxSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
) {
  const command = settings.binaryPath || "fx";
  const spawnCommand = yield* resolveSpawnCommand(command, args, { env: environment });
  return yield* spawnAndCollect(
    command,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: environment,
      shell: spawnCommand.shell,
      ...(cwd === undefined ? {} : { cwd }),
    }),
  );
});

/** Never opens an ACP session, which fx would save. */
export const runFxProbe = (
  settings: FxSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
) =>
  runFxCli(settings, args, environment, cwd).pipe(
    Effect.timeoutOption(resolveProviderProbeTimeoutMs("fx", AUTH_PROBE_TIMEOUT_MS, environment)),
    Effect.orElseSucceed(() => Option.none<CommandResult>()),
  );

/** Stdout of a successful run, or none. Never opens an ACP session, which fx would save. */
export const readFxCli = (
  settings: FxSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
) =>
  runFxProbe(settings, args, environment, cwd).pipe(
    Effect.map(Option.filter((output) => output.code === 0)),
    Effect.map(Option.map((output) => output.stdout)),
  );
