import { ProviderSetupError, type ProviderInstanceId } from "@t3tools/contracts";
import * as CliLogin from "@t3tools/provider-core/server/cliLogin";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { museAuthFile, readMuseLogin } from "./status.ts";

export const makeMuseAuth = Effect.fn("makeMuseAuth")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly binaryPath: string;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly onChanged: Effect.Effect<void>;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const login = readMuseLogin(options.environment, platform).pipe(
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );
  // Instances share `muse login` unless their environment points it at another credential file.
  const authPath = museAuthFile(options.environment, path);
  return yield* CliLogin.makeCliLoginAuth({
    instanceId: options.instanceId,
    credentialBinding: { owner: "provider", key: `muse:${authPath ?? "default"}` },
    runtime: Effect.succeed({ binaryPath: options.binaryPath, environment: options.environment }),
    cwd: options.cwd,
    methods: [{ id: "meta", name: "Meta account", description: null, args: ["login"] }],
    verify: () =>
      login.pipe(
        Effect.flatMap((auth) =>
          auth.status === "unauthenticated"
            ? Effect.fail(
                new ProviderSetupError({
                  instanceId: options.instanceId,
                  operation: "verify",
                  detail: "Muse Code did not save a sign-in.",
                }),
              )
            : Effect.void,
        ),
        Effect.ensuring(options.onChanged),
      ),
    logout: CliLogin.runCliCommand(options.binaryPath, ["logout"], options.environment).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.flatMap((output) =>
        Option.exists(output, (output) => output.code === 0)
          ? Effect.void
          : Effect.fail(
              new ProviderSetupError({
                instanceId: options.instanceId,
                operation: "logout",
                detail: "Muse Code could not sign out.",
              }),
            ),
      ),
      Effect.ensuring(options.onChanged),
    ),
  });
});
