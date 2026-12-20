import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

import packageJson from "../../package.json" with { type: "json" };
import { runningServiceLauncherVersion, runServicePreflight } from "../cloud/servicePreflight.ts";

const encodeResult = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const servicePreflightCommand = Command.make("__service-preflight", {
  databasePath: Flag.String("database-path"),
  launcherProtocol: Flag.Int("launcher-protocol"),
}).pipe(
  Command.unlisted,
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const launcherVersion = yield* runningServiceLauncherVersion;
      const result = runServicePreflight({ ...flags, launcherVersion, platform });
      yield* Console.log(yield* encodeResult(result));
    }),
  ),
);

export function runServicePreflightCli(args: ReadonlyArray<string>) {
  Command.runWith(servicePreflightCommand, { version: packageJson.version })(args).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain({ disableErrorReporting: true }),
  );
}
