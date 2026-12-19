import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { Command, Flag } from "effect/cli";

import packageJson from "../../package.json" with { type: "json" };
import { runServicePreflight } from "../cloud/servicePreflight.ts";
import {
  decodeServiceLauncherContext,
  SERVICE_LAUNCHER_CONTEXT_ENV,
} from "../cloud/serviceProtocol.ts";
import { AGENT_THREAD_ENV } from "../preview/PortScanner.ts";

// Remote and local updates pass the same arguments. Only a server's own request runs here with
// its launcher's context and no agent thread; T3 terminals and agents inherit the context but name
// their thread, and a local `t3 update` brings its own launcher.
const remoteLauncher = Effect.fn("cli.service_preflight.remote_launcher")(function* () {
  const environment = yield* HostProcess.Environment;
  const context = environment[SERVICE_LAUNCHER_CONTEXT_ENV];
  if (context === undefined || environment[AGENT_THREAD_ENV]) return undefined;
  return decodeServiceLauncherContext(context) ?? {};
});

export const servicePreflightCommand = Command.make("__service-preflight", {
  databasePath: Flag.String("database-path"),
  launcherProtocol: Flag.Int("launcher-protocol"),
}).pipe(
  Command.unlisted,
  Command.withHandler(({ databasePath, launcherProtocol }) =>
    remoteLauncher().pipe(
      Effect.flatMap((launcher) =>
        Console.log(
          JSON.stringify(
            runServicePreflight({ databasePath, launcherProtocol, remoteLauncher: launcher }),
          ),
        ),
      ),
      Effect.asVoid,
    ),
  ),
);

export function runServicePreflightCli(args: ReadonlyArray<string>) {
  Command.runWith(servicePreflightCommand, { version: packageJson.version })(args).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain({ disableErrorReporting: true }),
  );
}
