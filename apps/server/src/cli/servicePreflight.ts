import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { Command, Flag } from "effect/cli";

import packageJson from "../../package.json" with { type: "json" };
import { installedLauncherVersion, runServicePreflight } from "../cloud/servicePreflight.ts";
import * as ProcessRunner from "../processRunner.ts";

export const servicePreflightCommand = Command.make("__service-preflight", {
  databasePath: Flag.String("database-path"),
  launcherProtocol: Flag.Int("launcher-protocol"),
}).pipe(
  Command.unlisted,
  Command.withHandler(({ databasePath, launcherProtocol }) =>
    (launcherProtocol === 3
      ? installedLauncherVersion().pipe(Effect.provide(ProcessRunner.layer))
      : Effect.undefined
    ).pipe(
      Effect.flatMap((launcherVersion) =>
        Console.log(
          JSON.stringify(runServicePreflight({ databasePath, launcherProtocol, launcherVersion })),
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
