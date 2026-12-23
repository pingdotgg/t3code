import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as CliLogin from "@t3tools/provider-core/server/cliLogin";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { kiroAuthFromWhoami } from "./status.ts";

/** What decides where the CLI keeps its login. Instances that agree on it share one account. */
const KIRO_STORE_ENV_KEYS = [
  "USERPROFILE",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "LOCALAPPDATA",
  "APPDATA",
];

export const makeKiroAuth = Effect.fn("makeKiroAuth")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly binaryPath: string;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly onChanged: Effect.Effect<void>;
}) {
  const { environment } = options;
  const binaryPath = options.binaryPath || "kiro-cli";
  const store = [
    environment.HOME?.trim() || (yield* HostProcess.HomeDirectory),
    ...KIRO_STORE_ENV_KEYS.map((name) => environment[name]?.trim() ?? ""),
  ];
  return yield* CliLogin.makeCliLoginAuth({
    instanceId: options.instanceId,
    credentialKey: `kiro:${store.join("\n")}`,
    binaryPath,
    environment,
    cwd: options.cwd,
    methods: [
      {
        id: "kiro",
        name: "Kiro account",
        login: Effect.succeed({ args: ["login", "--license", "free", "--use-device-flow"] }),
      },
    ],
    isSignedIn: () =>
      CliLogin.runCliCommand(binaryPath, ["whoami", "--format", "json"], environment).pipe(
        Effect.map(
          (output) =>
            kiroAuthFromWhoami(Option.getOrUndefined(output), environment).status ===
            "authenticated",
        ),
      ),
    logoutCommands: Effect.succeed([{ args: ["logout"], detail: "Kiro CLI could not sign out." }]),
    onChanged: options.onChanged,
  });
});
