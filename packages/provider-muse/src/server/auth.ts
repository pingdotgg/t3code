import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as CliLogin from "@t3tools/provider-core/server/cliLogin";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { museAuthFile, readMuseLogin } from "./status.ts";

export const makeMuseAuth = Effect.fn("makeMuseAuth")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly binaryPath: string;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly onChanged: Effect.Effect<void>;
}) {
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
    credentialKey: `muse:${authPath ?? "default"}`,
    binaryPath: options.binaryPath,
    environment: options.environment,
    cwd: options.cwd,
    methods: [{ id: "meta", name: "Meta account", login: Effect.succeed({ args: ["login"] }) }],
    isSignedIn: () =>
      login.pipe(
        // A key that was saved before is not a sign-in.
        Effect.map((auth) => auth.status !== "unauthenticated" && auth.type !== "apiKey"),
      ),
    logoutCommands: login.pipe(
      Effect.map((auth) =>
        auth.canLogout === true
          ? [{ args: ["logout"], detail: "Muse Code could not sign out." }]
          : [],
      ),
    ),
    onChanged: options.onChanged,
  });
});
