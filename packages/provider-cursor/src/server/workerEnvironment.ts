import type { ProviderInstanceEnvironment } from "@t3tools/contracts/providerInstance";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import type * as CursorAgentSdk from "./CursorAgentSdk.ts";

/**
 * Variables laid over the host's environment in the SDK worker. Only the differences travel, so
 * every caller without any shares one worker, even after the server re-reads its own PATH.
 */
export type CursorWorkerEnvironment = Readonly<Record<string, Redacted.Redacted<string>>>;

// The SDK's own sign-in variables. Agents get their key explicitly, so the worker keeps what the
// host has and an instance's key never reaches agent shells.
const SDK_CREDENTIAL =
  /^(?:CURSOR|GROK_BUILD)_(?:API_KEY|API_KEY_FILE|AUTH_TOKEN|AUTH_TOKEN_FILE|SERVICE_ACCOUNT_KEY)$/iu;

/** Tells a worker started with another home to keep agents' history under the host's. */
export const CURSOR_STORE_HOME_ENV = "T3CODE_CURSOR_STORE_HOME";

const homeVariable = (platform: NodeJS.Platform) => (platform === "win32" ? "USERPROFILE" : "HOME");

/** `os.homedir()` in a worker started with `environment`, which is where the SDK looks. */
export const workerHomeDirectory = Effect.fnUntraced(function* (
  environment: NodeJS.ProcessEnv | undefined,
) {
  const home = environment?.[homeVariable(yield* HostProcess.Platform)];
  return home || (yield* HostProcess.HomeDirectory);
});

/**
 * Where the SDK keeps a workspace's agents under `home`. `defaultStateRoot` derives it from this
 * process's home alone, so that home is swapped for the length of the synchronous lookup.
 */
export function cursorStoreRoot(
  defaultStateRoot: (workspaceRef: string) => string,
  home: string,
  workspaceRef: string,
  platform: NodeJS.Platform,
) {
  const name = homeVariable(platform);
  const previous = process.env[name];
  process.env[name] = home;
  try {
    return defaultStateRoot(workspaceRef);
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

/** Gives every session and text generation of one provider instance that instance's variables. */
export const withInstanceEnvironment = Effect.fnUntraced(function* (
  runner: CursorAgentSdk.CursorAgentSdkRunner["Service"],
  environment: ProviderInstanceEnvironment,
) {
  const merged = yield* mergeProviderInstanceEnvironment(environment, {});
  const instance: CursorWorkerEnvironment = Object.fromEntries(
    Object.entries(merged).flatMap(([name, value]) =>
      value === undefined ? [] : [[name, Redacted.make(value)]],
    ),
  );
  const { textGenerate } = runner;
  return {
    ...runner,
    open: (input) => runner.open({ ...input, env: { ...instance, ...input.env } }),
    ...(textGenerate === undefined
      ? {}
      : {
          textGenerate: (input) => textGenerate({ ...input, env: { ...instance, ...input.env } }),
        }),
  } satisfies CursorAgentSdk.CursorAgentSdkRunner["Service"];
});

/** The environment a worker starts with, and a digest that tells such workers apart. */
export function resolveWorkerEnvironment(
  host: NodeJS.ProcessEnv,
  overrides: CursorWorkerEnvironment | undefined,
  platform: NodeJS.Platform,
  hostHome: string,
) {
  const windows = platform === "win32";
  const applied: Record<string, Redacted.Redacted<string>> = {};
  for (const [rawName, value] of Object.entries(overrides ?? {})) {
    const name = windows ? rawName.toUpperCase() : rawName;
    if (!SDK_CREDENTIAL.test(name) && name !== CURSOR_STORE_HOME_ENV) applied[name] = value;
  }
  const policy = { environment: applied };
  return {
    key: ProviderAdapter.runtimePolicyEnvironmentKey(policy),
    // Read at spawn time, so a PATH the server re-read since reaches the next worker.
    env: (): NodeJS.ProcessEnv => {
      const env = { ...host };
      // A Windows child gets the first spelling in sort order, so drop the inherited one.
      if (windows) {
        for (const name of Object.keys(env)) {
          if (Object.hasOwn(applied, name.toUpperCase())) delete env[name];
        }
      }
      const home = applied[homeVariable(platform)];
      return {
        ...env,
        ...ProviderAdapter.runtimePolicyEnvironment(policy),
        ...(home === undefined || Redacted.value(home) === hostHome
          ? {}
          : { [CURSOR_STORE_HOME_ENV]: hostHome }),
      };
    },
  };
}

type WorkspaceEnvironment = Pick<ProviderAdapter.ProviderAdapterRuntimePolicy, "environment">;

/** `base` with the workspace variables laid over it, for processes T3 starts for the agent. */
export const withWorkspaceEnvironment = (
  base: NodeJS.ProcessEnv,
  workspace: WorkspaceEnvironment,
): NodeJS.ProcessEnv => ({ ...base, ...ProviderAdapter.runtimePolicyEnvironment(workspace) });

export class CursorBackgroundWorkBlocksRestartError extends Schema.TaggedError<CursorBackgroundWorkBlocksRestartError>()(
  "CursorBackgroundWorkBlocksRestartError",
  {},
) {
  override get message(): string {
    return "Grok Build has background work that switching to this repository's new GitHub account would cancel. Wait for it to finish, or stop it, then send the message again.";
  }
}
export const isCursorBackgroundWorkBlocksRestartError = Schema.is(
  CursorBackgroundWorkBlocksRestartError,
);

/**
 * Whether an open agent can run a turn that asks for `next`. A worker keeps the variables it
 * started with and closing the agent ends its background shells, so a renewed token waits for
 * them and another account is refused until they end. The agent's own wake for a finished shell
 * still runs, since nobody would resend it.
 */
export const canReuseWorkspaceEnvironment = (
  current: WorkspaceEnvironment,
  next: WorkspaceEnvironment,
  runsBackgroundWork: boolean,
  isShellWake: boolean,
) => {
  if (
    ProviderAdapter.runtimePolicyEnvironmentKey(current) ===
    ProviderAdapter.runtimePolicyEnvironmentKey(next)
  ) {
    return Effect.succeed(true);
  }
  if (!runsBackgroundWork) return Effect.succeed(false);
  return isShellWake ||
    ProviderAdapter.runtimePolicyEnvironmentAccountKey(current) ===
      ProviderAdapter.runtimePolicyEnvironmentAccountKey(next)
    ? Effect.succeed(true)
    : Effect.fail(new CursorBackgroundWorkBlocksRestartError());
};
