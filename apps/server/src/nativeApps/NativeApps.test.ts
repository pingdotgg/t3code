import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { manageNativeApps } from "../../scripts/native-apps.ts";
import * as ServerConfig from "../config.ts";
import { encodeGrant, filename } from "./grants.ts";
import * as NativeApps from "./NativeApps.ts";

const services = Layer.merge(NodeServices.layer, NodeCrypto.layer);
const host = ServerConfig.layerTest(process.cwd(), { prefix: "native-apps-" }).pipe(
  Layer.provideMerge(services),
);
const data = { projectId: "company-1", threadId: "thread-123", provider: "local" };
const note = "An invented note.\n--filename=/other <span>A & B</span>";
const review = { ...data, action: "show-note" as const, note };

it.live(
  "limits access to the selected project and action and previews the literal payload over stdin",
  () =>
    Effect.gen(function* () {
      const state = (yield* ServerConfig.ServerConfig).stateDir;
      const enabled = yield* NativeApps.makeEnabled;
      const available = enabled(Effect.succeed(data.projectId));
      expect(yield* available).toBe(false);
      const answers = ["0", "0", "1", "", ""];
      yield* manageNativeApps(state, (name) =>
        Effect.succeed(
          name === "sqlite3"
            ? '[{"project_id":"company-1","title":"Team A"}]'
            : (answers.shift() ?? ""),
        ),
      );
      expect(yield* available).toBe(true);
      expect(yield* enabled(Effect.succeed("other"))).toBe(false);

      const real = yield* ChildProcessSpawner.ChildProcessSpawner;
      let launches = 0;
      const fake = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (command._tag !== "StandardCommand" || command.command !== "/usr/bin/zenity")
            return yield* Effect.die("unexpected command");
          expect(command.args.join(" ")).not.toContain(note);
          const expected =
            launches++ === 0
              ? "Show a plain-text note in Zenity\nProject Team A\nProject ID company-1\nThread thread-123\nAgent local\n\nNote from the agent\n\n" +
                note
              : note;
          return yield* real.spawn(
            ChildProcess.make(
              process.execPath,
              [
                "-e",
                "process.exitCode = require('node:fs').readFileSync(0, 'utf8') === process.argv[1] ? 0 : 2",
                expected,
              ],
              command.options,
            ),
          );
        }),
      );
      const apps = yield* NativeApps.NativeApps.pipe(
        Effect.provide(NativeApps.layer),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake),
      );
      yield* Effect.flip(apps.request({ ...review, projectId: "other" }, Effect.void));
      yield* Effect.flip(
        apps.request({ ...review, action: "calculator", note: undefined }, Effect.void),
      );
      yield* Effect.flip(apps.request({ ...review, note: "\u0000" }, Effect.void));
      expect(launches).toBe(0);
      yield* apps.request(review, Effect.void);
      expect(launches).toBe(2);
      yield* manageNativeApps(state, () => Effect.succeed("1"));
      expect(yield* available).toBe(false);
      yield* Effect.flip(apps.request(review, Effect.void));
      expect(launches).toBe(2);
    }).pipe(Effect.provide(host)),
);

it.live.each(["revoke", "stop", "decline", "caller changed"])(
  "closes the disposable process on %s",
  (event) =>
    Effect.gen(function* () {
      const state = (yield* ServerConfig.ServerConfig).stateDir;
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const directory = path.join(state, "native-apps");
      const file = path.join(directory, filename(data.projectId, "calculator"));
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs.writeFileString(
        file,
        yield* encodeGrant({
          id: "grant",
          projectId: data.projectId,
          title: "Team A",
          action: "calculator",
        }),
      );
      const real = yield* ChildProcessSpawner.ChildProcessSpawner;
      const active = yield* Deferred.make<void>();
      const handles: ChildProcessSpawner.ChildProcessHandle[] = [];
      const fake = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (command._tag !== "StandardCommand") return yield* Effect.die("unexpected pipeline");
          const preview = command.args.includes("--text-info");
          const marker = command.args.includes("--info");
          if (!preview && !marker) {
            expect(command.command).toBe("/usr/bin/kcalc");
            expect(command.args).toHaveLength(0);
          }
          const code = preview
            ? "require('node:fs').readFileSync(0);process.exitCode=" + (event === "decline" ? 1 : 0)
            : marker && event === "stop"
              ? "process.exitCode=0"
              : "setInterval(()=>{},60000)";
          const proc = yield* real.spawn(
            ChildProcess.make(process.execPath, ["-e", code], command.options),
          );
          handles.push(proc);
          if (handles.length === 3) yield* Deferred.succeed(active, undefined);
          return proc;
        }),
      );
      const apps = yield* NativeApps.NativeApps.pipe(
        Effect.provide(NativeApps.layer),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake),
      );
      const recheck = Effect.suspend(() =>
        event === "caller changed" && handles.length ? Effect.fail("changed") : Effect.void,
      );
      const request = apps.request({ ...data, action: "calculator" }, recheck);
      const pending = yield* Effect.forkChild(Effect.flip(request));
      if (event === "revoke") {
        yield* Deferred.await(active);
        expect(
          (yield* Effect.flip(apps.request({ ...data, action: "calculator" }, Effect.void)))
            .message,
        ).toContain("Another");
        yield* fs.remove(file);
      }
      const failure = yield* Fiber.join(pending);
      expect(typeof failure === "string" ? failure : failure.message).toMatch(
        event === "revoke" ? /revoked/ : event === "caller changed" ? /changed/ : /stopped/,
      );
      expect(handles.length).toBe(event === "decline" || event === "caller changed" ? 1 : 3);
      for (const handle of handles) expect(yield* handle.isRunning).toBe(false);
    }).pipe(Effect.provide(host)),
);
