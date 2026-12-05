import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as VibeClient from "./client.ts";

const liveBinary = process.env["T3_VIBE_LIVE_BINARY"] ?? "";

it.effect.skipIf(!liveBinary)("reads the native model catalog with an isolated Vibe home", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vibe-workspace-" });
      const vibeHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vibe-home-" });
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const child = yield* spawner.spawn(
        ChildProcess.make(liveBinary, [], {
          cwd,
          env: { ...process.env, VIBE_HOME: vibeHome },
        }),
      );
      const client = Context.get(
        yield* Layer.build(VibeClient.layerChildProcess(child)),
        VibeClient.VibeAppServerClient,
      );
      const init = yield* client.initialize({ clientName: "t3-test", clientVersion: "0.0.0" });
      expect(init.serverInfo.name).toBe("vibe-app-server");
      yield* client.initialized();
      const config = yield* client.configRead();
      expect(config.models?.length).toBeGreaterThan(0);
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);
