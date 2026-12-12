import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as RestartGuard from "../dispatchPair/RestartGuard.ts";
import * as ActivationGuard from "./ActivationGuard.ts";
import * as LaunchFence from "./LaunchFence.ts";

const record = (expires_at: string) =>
  JSON.stringify({
    v: 1,
    account: "operator",
    id: "hold",
    operator: "operator",
    reason: "update",
    closed_at: "1970-01-01T00:00:00Z",
    expires_at,
    token_sha256: "secret-digest",
  });
const valid = record("2099-01-01T00:00:00Z");
const invalidFences = [
  { title: "an open fence", contents: null, reason: "open" },
  { title: "a fence at its expiry", contents: record("1970-01-01T00:00:00Z"), reason: "stale" },
  { title: "a malformed fence", contents: "{", reason: "unreadable" },
] as const;

const makeProfile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-activation-" });
  const { stateDir, serverRuntimeStatePath } = yield* ServerConfig.deriveServerPaths(
    baseDir,
    undefined,
  );
  const origin = "http://127.0.0.1:3748";
  yield* fs.makeDirectory(stateDir, { recursive: true });
  yield* fs.writeFileString(
    path.join(baseDir, "service.env"),
    `T3CODE_LAUNCH_FENCE_ENFORCE=true\nDP_FENCE_DIR=${baseDir}\nDP_FENCE_ACCOUNT=operator\n`,
  );
  return {
    baseDir,
    origin,
    writeFence: (contents: string) =>
      fs.writeFileString(path.join(baseDir, "operator.json"), contents),
    recordServer: fs.writeFileString(
      serverRuntimeStatePath,
      JSON.stringify({
        version: 1,
        pid: process.pid,
        port: 3748,
        origin,
        startedAt: "2026-01-01T00:00:00Z",
      }),
    ),
  };
});

it.layer(NodeServices.layer)("activation guard", (it) => {
  it.effect.each(
    (["server", "CLI"] as const).flatMap((mode) =>
      invalidFences.map((testCase) => ({ mode, ...testCase })),
    ),
  )("$mode refuses $title", ({ mode, contents, reason }) =>
    Effect.gen(function* () {
      const profile = yield* makeProfile;
      yield* profile.recordServer;
      const fence = yield* LaunchFence.make({
        dir: profile.baseDir,
        account: "operator",
        enforced: true,
      });
      const layer =
        mode === "server"
          ? ActivationGuard.layerInProcess.pipe(
              Layer.provide(Layer.succeed(LaunchFence.LaunchFence, fence)),
              Layer.provide(Layer.succeed(RestartGuard.RestartGuard, RestartGuard.idle)),
            )
          : ActivationGuard.layerCli(() =>
              Effect.die("an invalid fence must refuse before requesting status"),
            );
      const check = ActivationGuard.checkForHome(profile.baseDir).pipe(Effect.provide(layer));

      if (contents !== null) yield* profile.writeFence(contents);
      expect(yield* check.pipe(Effect.flip)).toMatchObject({
        _tag: "ActivationRefusedError",
        reason,
      });
    }).pipe(Effect.provideService(HostProcess.Environment, {})),
  );

  it.effect.each([
    { owedWakes: 1, unreadable: false },
    { owedWakes: 0, unreadable: true },
  ])(
    "checks protected work again after success when it changes to $owedWakes owed wakes and unreadable=$unreadable",
    (change) =>
      Effect.gen(function* () {
        const profile = yield* makeProfile;
        yield* profile.writeFence(valid);
        const fence = yield* LaunchFence.make({
          dir: profile.baseDir,
          account: "operator",
          enforced: true,
        });
        const idle = yield* RestartGuard.idle.protectedWork;
        let work = idle;
        const check = ActivationGuard.checkForHome(profile.baseDir);

        yield* Effect.gen(function* () {
          expect(yield* check).toBeUndefined();
          work = { ...idle, ...change };
          expect(yield* check.pipe(Effect.flip)).toMatchObject({
            _tag: "ActivationRefusedError",
            reason: "protected-work",
          });
        }).pipe(
          Effect.provide(ActivationGuard.layerInProcess),
          Effect.provideService(LaunchFence.LaunchFence, fence),
          Effect.provideService(RestartGuard.RestartGuard, {
            ...RestartGuard.idle,
            protectedWork: Effect.sync(() => work),
          }),
        );
      }),
  );

  it.effect(
    "uses the fence alone until a server is running and reads its status again after success",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeProfile;
        yield* profile.writeFence(valid);
        let status = Effect.succeed({ okToUpdate: true });
        const calls: Array<[string, string]> = [];
        yield* Effect.gen(function* () {
          const check = ActivationGuard.checkForHome(profile.baseDir);
          expect(yield* check).toBeUndefined();
          expect(calls).toEqual([]);

          yield* profile.recordServer;
          expect(yield* check).toBeUndefined();
          status = Effect.succeed({ okToUpdate: false });
          expect(yield* check.pipe(Effect.flip)).toMatchObject({ reason: "server-not-ready" });
          expect(calls).toEqual([
            [profile.baseDir, profile.origin],
            [profile.baseDir, profile.origin],
          ]);
        }).pipe(
          Effect.provide(
            ActivationGuard.layerCli((baseDir, origin) => {
              calls.push([baseDir, origin]);
              return status;
            }),
          ),
        );
      }).pipe(Effect.provideService(HostProcess.Environment, {})),
  );

  it.effect.each(["connection refused", "malformed report"])(
    "refuses when the status client reports %s",
    (failure) =>
      Effect.gen(function* () {
        const profile = yield* makeProfile;
        yield* profile.writeFence(valid);
        yield* profile.recordServer;
        const error = yield* ActivationGuard.checkForHome(profile.baseDir).pipe(
          Effect.provide(ActivationGuard.layerCli(() => Effect.fail(failure))),
          Effect.flip,
        );
        expect(error).toMatchObject({
          _tag: "ActivationRefusedError",
          reason: "status-unavailable",
        });
      }).pipe(Effect.provideService(HostProcess.Environment, {})),
  );
});
