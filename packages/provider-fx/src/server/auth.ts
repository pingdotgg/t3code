import { ProviderSetupError, type ProviderInstanceId } from "@t3tools/contracts";
import * as CliLogin from "@t3tools/provider-core/server/cliLogin";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";

import type { FxSettings } from "../settings.ts";
import { FX_BUILT_IN_BACKENDS, readFxBackendAuth } from "./status.ts";

// Google logout also deletes a saved Gemini API key.
const isAccount = (method: string) => method !== "missing" && !/key/i.test(method);

export const makeFxAuth = Effect.fn("makeFxAuth")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly settings: FxSettings;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly runtime: Effect.Effect<CliLogin.CliRuntime, never, Scope.Scope>;
  readonly onChanged: Effect.Effect<void>;
}) {
  const backendAuth = (backend: string, { binaryPath, environment }: CliLogin.CliRuntime) =>
    readFxBackendAuth({ ...options.settings, binaryPath }, environment, backend);
  const path = yield* Path.Path;
  // fx keeps sign-ins in its profile (`FX_HOME`, else `~/.fx`), except that macOS keeps Vercel and
  // Google sign-ins in the Keychain every profile shares.
  const home = options.environment.HOME?.trim() || (yield* HostProcess.HomeDirectory);
  const fxHome = options.environment.FX_HOME?.trim() || path.join(home, ".fx");
  const keychain =
    (yield* HostProcess.Platform) === "darwin" && options.environment.FX_DISABLE_KEYCHAIN !== "1";
  return yield* CliLogin.makeCliLoginAuth({
    instanceId: options.instanceId,
    credentialKey: keychain ? "fx" : `fx:${path.resolve(fxHome)}`,
    runtime: options.runtime,
    cwd: options.cwd,
    methods: FX_BUILT_IN_BACKENDS.map((backend) => ({
      id: backend.id,
      name: backend.name,
      login: Effect.succeed({ args: ["login", backend.account] }),
    })),
    isSignedIn: (backend, runtime) =>
      backendAuth(backend, runtime).pipe(Effect.map((auth) => Option.exists(auth, isAccount))),
    onChanged: options.onChanged,
    logoutCommands: Effect.fn("FxAuth.logoutCommands")(function* (runtime) {
      const commands = [];
      for (const { id, name, account } of FX_BUILT_IN_BACKENDS) {
        const auth = yield* backendAuth(id, runtime);
        if (Option.isNone(auth))
          return yield* new ProviderSetupError({
            instanceId: options.instanceId,
            operation: "logout",
            detail: `fx could not read whether ${name} is signed in, so it was not signed out.`,
          });
        if (isAccount(auth.value))
          commands.push({ args: ["logout", account], detail: `fx could not sign out of ${name}.` });
      }
      return commands;
    }),
  });
});
