import { FleetRolloutBlockers } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";

export class FleetRolloutDiagnostics extends Context.Service<
  FleetRolloutDiagnostics,
  { readonly blockers: Effect.Effect<FleetRolloutBlockers | null> }
>()("t3/diagnostics/FleetRolloutDiagnostics") {}

const decodeBlockers = Schema.decodeUnknownEffect(Schema.fromJsonString(FleetRolloutBlockers));

const make = Effect.fn("FleetRolloutDiagnostics.make")(function* () {
  const { dbPath } = yield* ServerConfig.ServerConfig;
  const { join } = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const processes = yield* ProcessRunner.ProcessRunner;
  const home = join(yield* HostProcess.HomeDirectory, ".t3");
  const version = packageJson.version;
  const stagedHelper = join(home, "fleet-staging", version, "t3-fork-deploy");
  const archivedHelper = join(home, "fleet-archive", version, "helper-linux-x64");

  const blockers = Effect.fn("FleetRolloutDiagnostics.blockers")(function* () {
    // The rollout helper always reads the default fleet database.
    if (
      dbPath !== join(home, "userdata", "statev2.sqlite") ||
      !/^\d+\.\d+\.\d+-(?:preview|nightly)\.\d{8}\.\d+$/.test(version) ||
      !(yield* fs.exists(dbPath))
    ) {
      return null;
    }
    const command = (yield* fs.exists(stagedHelper)) ? stagedHelper : archivedHelper;
    if (!(yield* fs.exists(command))) return null;
    const probe = yield* processes.run({
      command,
      args: ["host-active"],
      timeout: "3 seconds",
      maxOutputBytes: 128 * 1024,
    });
    return probe.code === 0 ? yield* decodeBlockers(probe.stdout) : null;
  });

  return FleetRolloutDiagnostics.of({
    blockers: blockers().pipe(Effect.orElseSucceed(() => null)),
  });
});

export const layer = Layer.effect(FleetRolloutDiagnostics, make()).pipe(
  Layer.provide(ProcessRunner.layer),
);
