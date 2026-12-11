import { ProviderSetupError, type ProviderInstanceId } from "@t3tools/contracts";
import * as CliLogin from "@t3tools/provider-core/server/cliLogin";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { FxSettings } from "../settings.ts";
import { FX_BUILT_IN_BACKENDS, readFxBackendAuth } from "./status.ts";

const signedIn = (auth: Option.Option<string>) =>
  Option.exists(auth, (method) => method !== "missing");

export const makeFxAuth = Effect.fn("makeFxAuth")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly settings: FxSettings;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly runtime: Effect.Effect<
    { readonly binaryPath: string; readonly environment: NodeJS.ProcessEnv },
    never,
    Scope.Scope
  >;
  readonly onChanged: Effect.Effect<void>;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const backendAuth = (backend: string) =>
    Effect.scoped(
      options.runtime.pipe(
        Effect.flatMap(({ binaryPath, environment }) =>
          readFxBackendAuth({ ...options.settings, binaryPath }, environment, backend),
        ),
      ),
    ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
  const path = yield* Path.Path;
  // fx keeps sign-ins in its profile (`FX_HOME`, else `~/.fx`), except that macOS keeps Vercel and
  // Google sign-ins in the Keychain every profile shares.
  const fxHome = options.environment.FX_HOME?.trim();
  const keychain =
    (yield* HostProcess.Platform) === "darwin" && options.environment.FX_DISABLE_KEYCHAIN !== "1";
  return yield* CliLogin.makeCliLoginAuth({
    instanceId: options.instanceId,
    credentialBinding: {
      owner: "provider",
      key: fxHome && !keychain ? `fx:${path.resolve(fxHome)}` : "fx",
    },
    runtime: options.runtime,
    cwd: options.cwd,
    methods: FX_BUILT_IN_BACKENDS.map((backend) => ({
      id: backend.id,
      name: backend.name,
      description: null,
      args: ["login", backend.account],
    })),
    verify: (backend) =>
      backendAuth(backend).pipe(
        Effect.flatMap((auth) =>
          signedIn(auth)
            ? Effect.void
            : Effect.fail(
                new ProviderSetupError({
                  instanceId: options.instanceId,
                  operation: "verify",
                  detail: "fx did not save a sign-in for this backend.",
                }),
              ),
        ),
        Effect.ensuring(options.onChanged),
      ),
    // Signs out of each signed-in account. `fx logout google` also deletes a saved Gemini API
    // key, so Google keeps it while fx reports it in use; `fx logout vercel` never removes a key.
    logout: Effect.forEach(
      FX_BUILT_IN_BACKENDS,
      (backend) =>
        backendAuth(backend.id).pipe(
          Effect.flatMap((auth) =>
            Option.isNone(auth)
              ? Effect.fail(
                  new ProviderSetupError({
                    instanceId: options.instanceId,
                    operation: "logout",
                    detail: `fx could not read whether ${backend.name} is signed in, so it was not signed out.`,
                  }),
                )
              : !signedIn(auth) || (backend.id === "google" && /key/i.test(auth.value))
                ? Effect.void
                : Effect.scoped(
                    options.runtime.pipe(
                      Effect.flatMap(({ binaryPath, environment }) =>
                        CliLogin.runCliCommand(
                          binaryPath,
                          ["logout", backend.account],
                          environment,
                        ),
                      ),
                    ),
                  ).pipe(
                    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                    Effect.flatMap((output) =>
                      Option.exists(output, (output) => output.code === 0)
                        ? Effect.void
                        : Effect.fail(
                            new ProviderSetupError({
                              instanceId: options.instanceId,
                              operation: "logout",
                              detail: `fx could not sign out of ${backend.name}.`,
                            }),
                          ),
                    ),
                  ),
          ),
        ),
      { discard: true },
    ).pipe(Effect.ensuring(options.onChanged)),
  });
});
