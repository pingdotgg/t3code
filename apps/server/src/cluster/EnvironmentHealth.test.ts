/**
 * Unit: EnvironmentHealth reads the host registry's verdicts. Only a host the registry lists
 * and reports dead counts as down; unknown hosts, live hosts and registry failures read as
 * no verdict, so callers keep their own timeouts.
 */
import type { ClusterHostReport } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ClusterRegistry from "./ClusterRegistry.ts";
import * as EnvironmentHealth from "./EnvironmentHealth.ts";
import { resumeLeaseName } from "./clusterModel.ts";

const report = (environmentId: string, label: string): ClusterHostReport =>
  ({
    kind: "t3",
    version: 1,
    environmentId,
    label,
    serverVersion: "0.0.0",
    resources: null,
    score: null,
    skip: null,
    repositories: [],
    threads: [],
    moves: [],
    next: null,
  }) as unknown as ClusterHostReport;

const registryHosts = [
  { host: "t3:env-dead", lastSeen: 1_000, alive: false, info: report("env-dead", "debian-nils") },
  { host: "t3:env-live", lastSeen: 990_000, alive: true, info: report("env-live", "gerrit-pc") },
];

const unreachable = new ClusterRegistry.ClusterRegistryError({ operation: "hosts", cause: null });

const healthWith = (options: { readonly failing?: boolean } = {}) =>
  EnvironmentHealth.EnvironmentHealth.pipe(
    Effect.provide(
      EnvironmentHealth.layer.pipe(
        Layer.provide(
          Layer.succeed(ClusterRegistry.ClusterRegistry, {
            client: Option.some({
              heartbeat: () => Effect.void,
              hosts: options.failing
                ? Effect.fail(unreachable)
                : Effect.succeed({ now: 1_000_000, hosts: registryHosts }),
              lastHosts: Effect.succeedNone,
              leases: Effect.succeed([]),
              acquire: () => Effect.die("unused"),
              readState: (name: string) =>
                options.failing
                  ? Effect.fail(unreachable)
                  : Effect.succeed(
                      name === resumeLeaseName("thread-moved")
                        ? Option.some({
                            toEnvironmentId: "env-live",
                            toThreadId: "thread-resumed",
                            at: 5_000,
                          })
                        : Option.none(),
                    ),
              writeState: () => Effect.void,
            }),
          }),
        ),
      ),
    ),
  );

describe("EnvironmentHealth", () => {
  it.effect("reports a listed host without a heartbeat as down, others as unknown", () =>
    Effect.gen(function* () {
      const health = yield* healthWith();
      expect(yield* health.down("env-dead")).toEqual({ lastSeen: 1_000 });
      expect(yield* health.down("env-live")).toBeNull();
      expect(yield* health.down("env-unlisted")).toBeNull();
    }),
  );

  it.effect("names the thread the cluster resumed a lost one as, with its host's label", () =>
    Effect.gen(function* () {
      const health = yield* healthWith();
      expect(yield* health.resumedAs("thread-moved")).toEqual({
        environmentId: "env-live",
        threadId: "thread-resumed",
        label: "gerrit-pc",
      });
      expect(yield* health.resumedAs("thread-other")).toBeNull();
    }),
  );

  it.effect("an unreachable registry gives no verdict", () =>
    Effect.gen(function* () {
      const health = yield* healthWith({ failing: true });
      expect(yield* health.down("env-dead")).toBeNull();
      expect(yield* health.resumedAs("thread-moved")).toBeNull();
    }),
  );

  it.effect("without a registry nothing is known", () =>
    Effect.gen(function* () {
      const health = yield* EnvironmentHealth.EnvironmentHealth.pipe(
        Effect.provide(
          EnvironmentHealth.layer.pipe(
            Layer.provide(
              Layer.succeed(ClusterRegistry.ClusterRegistry, { client: Option.none() }),
            ),
          ),
        ),
      );
      expect(health).toBe(EnvironmentHealth.unknownHealth);
    }),
  );
});
