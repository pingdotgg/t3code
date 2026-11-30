// @effect-diagnostics nodeBuiltinImport:off -- the fleet lives in the user's home, which Effect's Path does not expose.
import * as NodeOS from "node:os";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";

export interface FleetReservationsSnapshot {
  /** This host's fleet node name, when this machine is part of a fleet. */
  readonly node?: string;
  /** RAM leases hold, by node; empty without a fleet controller here. */
  readonly reservedMemoryBytes: Readonly<Record<string, number>>;
}

/**
 * RAM the fleet holds per node (gils-studio/home#290), so load balancing does not put a session
 * where a build is about to run. Read from `fleet leases --json` on the controller.
 */
export class FleetReservations extends Context.Service<
  FleetReservations,
  { readonly read: Effect.Effect<FleetReservationsSnapshot> }
>()("t3/fleet/FleetReservations") {}

const GIB = 1024 ** 3;
/** A whole-node lease leaves nothing for sessions there. */
export const WHOLE_NODE_RESERVED = Number.MAX_SAFE_INTEGER;

/** `fleet leases --json` -> reserved bytes by node. Shares count their `mem` GB, whole leases all. */
export function parseFleetLeases(stdout: string, now: number): Record<string, number> {
  let rows: unknown;
  try {
    rows = JSON.parse(stdout);
  } catch {
    return {};
  }
  if (!Array.isArray(rows)) return {};
  const reserved: Record<string, number> = {};
  for (const row of rows as ReadonlyArray<Record<string, unknown> | null>) {
    const resource = row?.resource;
    if (typeof resource !== "string" || !resource.startsWith("node:")) continue;
    if (typeof row?.until === "number" && row.until <= now) continue;
    const node = resource.slice("node:".length);
    if (node === "") continue;
    const mem = row?.mem;
    const bytes =
      typeof mem === "number" && Number.isFinite(mem) && mem >= 0
        ? Math.round(mem * GIB)
        : WHOLE_NODE_RESERVED;
    reserved[node] = Math.min(WHOLE_NODE_RESERVED, (reserved[node] ?? 0) + bytes);
  }
  return reserved;
}

/** The node the controller config marks as itself, else the one named like this machine. */
export function fleetNodeFromConfig(configJson: string, hostname: string): string | undefined {
  let config: unknown;
  try {
    config = JSON.parse(configJson);
  } catch {
    return undefined;
  }
  const nodes = (config as { nodes?: unknown } | null)?.nodes;
  if (!Array.isArray(nodes)) return undefined;
  const named = nodes.filter(
    (node): node is { name: string; local?: unknown } =>
      typeof node?.name === "string" && node.name !== "",
  );
  return (
    named.find((node) => node.local === true)?.name ??
    named.find((node) => node.name.toLowerCase() === hostname.toLowerCase())?.name
  );
}

const make = Effect.gen(function* () {
  const runner = yield* ProcessRunner.ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const home = NodeOS.homedir();
  const fleetHome = path.join(home, ".fleet");
  const cli =
    Option.getOrUndefined(yield* Config.String("T3CODE_FLEET_CLI").pipe(Config.option)) ??
    path.join(fleetHome, "app", "src", "cli.ts");

  const nodeFromEnv = Option.getOrUndefined(
    yield* Config.String("T3CODE_FLEET_NODE").pipe(Config.option),
  )?.trim();

  const nodeName = Effect.gen(function* () {
    const fromEnv = nodeFromEnv;
    if (fromEnv) return fromEnv;
    const config = yield* fs
      .readFileString(path.join(fleetHome, "config.json"))
      .pipe(Effect.orElseSucceed(() => ""));
    const fromConfig = config === "" ? undefined : fleetNodeFromConfig(config, NodeOS.hostname());
    if (fromConfig) return fromConfig;
    // A node without the controller still has its fleet root, named after the machine.
    const isNode = yield* fs
      .exists(platform === "win32" ? "C:\\fleet" : path.join(home, "fleet"))
      .pipe(Effect.orElseSucceed(() => false));
    return isNode ? NodeOS.hostname().toLowerCase() : undefined;
  });

  const sample = Effect.gen(function* () {
    const node = yield* nodeName;
    const now = yield* Clock.currentTimeMillis;
    const reservedMemoryBytes = (yield* fs.exists(cli).pipe(Effect.orElseSucceed(() => false)))
      ? yield* runner
          .run({
            command: "node",
            args: ["--no-warnings", cli, "leases", "--json"],
            timeout: Duration.seconds(10),
            timeoutBehavior: "timedOutResult",
            maxOutputBytes: 256 * 1024,
            outputMode: "truncate",
          })
          .pipe(
            Effect.map((result) =>
              result.timedOut || result.code !== 0 ? {} : parseFleetLeases(result.stdout, now),
            ),
            Effect.catchCause((cause) =>
              Effect.logDebug("fleet leases read failed", cause).pipe(Effect.as({})),
            ),
          )
      : {};
    return { ...(node === undefined ? {} : { node }), reservedMemoryBytes };
  });

  const cache = yield* Cache.make({
    capacity: 1,
    lookup: (_key: "fleet") => sample,
    // Each `fleet leases` reads the host registry, whose request budget every host shares
    // (gils-studio/home#644); a minute-old reservation is still good for placing a session.
    timeToLive: "60 seconds",
  });
  return FleetReservations.of({ read: Cache.get(cache, "fleet") });
});

export const layer = Layer.effect(FleetReservations, make);
