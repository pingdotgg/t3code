import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

describe("refresh:check-upstream-baseline", () => {
  it.live(
    "distinguishes new Refresh files from upstream changes and checks their registrations",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const node = yield* HostProcess.ExecutablePath;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "refresh-baseline-" });
        const hostEnv = yield* HostProcess.Environment;
        const env = {
          ...Object.fromEntries(Object.entries(hostEnv).filter(([key]) => !key.startsWith("GIT_"))),
          HOME: root,
          XDG_CONFIG_HOME: root,
          GIT_CONFIG_GLOBAL: path.join(root, ".gitconfig"),
          GIT_CONFIG_NOSYSTEM: "1",
        };
        const run = Effect.fnUntraced(function* (executable: string, args: ReadonlyArray<string>) {
          const child = yield* spawner.spawn(
            ChildProcess.make(executable, args, { cwd: root, env, stderr: "inherit" }),
          );
          const stdout = yield* child.stdout.pipe(Stream.decodeText(), Stream.mkString);
          return { stdout, exitCode: yield* child.exitCode };
        }, Effect.scoped);
        const git = (...args: string[]) =>
          run("git", args).pipe(
            Effect.map(({ stdout, exitCode }) => {
              expect(exitCode, `git ${args.join(" ")}`).toBe(0);
              return stdout.trim();
            }),
          );

        yield* git("init", "--quiet");
        yield* git("config", "user.name", "Fixture");
        yield* git("config", "user.email", "fixture@example.invalid");
        const upstreamPath = "upstream file.ts";
        yield* fs.writeFileString(path.join(root, upstreamPath), "upstream\n");
        yield* git("add", upstreamPath);
        yield* git("commit", "--quiet", "-m", "Upstream baseline");
        const upstreamCommit = yield* git("rev-parse", "HEAD");

        const patchesDir = "refresh/patches";
        yield* fs.makeDirectory(path.join(root, patchesDir), { recursive: true });
        yield* fs.writeFileString(
          path.join(root, "refresh", "upstream-baseline.json"),
          JSON.stringify({
            upstreamRepo: "fixture/upstream",
            upstreamCommit,
            syncedAt: "2026-12-08",
            patchesDir,
          }),
        );
        const ownedFile = "refresh/owned.ts";
        yield* fs.writeFileString(path.join(root, ownedFile), "owned\n");
        yield* git("add", ownedFile);
        yield* git("commit", "--quiet", "-m", "Add a Refresh-owned file");

        const script = path.resolve(
          import.meta.dirname,
          "../../apps/server/src/plugins/baseline/checkUpstreamBaseline.ts",
        );
        const check = run(node, [script]);
        const ownedOnly = yield* check;
        expect(ownedOnly.exitCode).toBe(0);
        expect(JSON.parse(ownedOnly.stdout)).toEqual({
          upstreamCommit,
          modifiedUpstreamPaths: [],
          ok: true,
        });

        yield* fs.writeFileString(path.join(root, upstreamPath), "modified\n");
        const unregistered = yield* check;
        expect(unregistered.exitCode).toBe(1);
        expect(JSON.parse(unregistered.stdout)).toEqual({
          upstreamCommit,
          modifiedUpstreamPaths: [upstreamPath],
          ok: false,
          unregistered: [upstreamPath],
          missingExitCondition: [],
        });

        const patchPath = path.join(root, patchesDir, "upstream.json");
        const patch = {
          id: "upstream",
          upstreamPath,
          summary: "Change upstream",
          reason: "Fixture",
        };
        yield* fs.writeFileString(patchPath, JSON.stringify(patch));
        const missingExitCondition = yield* check;
        expect(missingExitCondition.exitCode).toBe(1);
        expect(JSON.parse(missingExitCondition.stdout)).toEqual({
          upstreamCommit,
          modifiedUpstreamPaths: [upstreamPath],
          ok: false,
          unregistered: [],
          missingExitCondition: [upstreamPath],
        });

        yield* fs.writeFileString(
          patchPath,
          JSON.stringify({ ...patch, exitCondition: "Upstream takes the fix" }),
        );
        const registered = yield* check;
        expect(registered.exitCode).toBe(0);
        expect(JSON.parse(registered.stdout)).toEqual({
          upstreamCommit,
          modifiedUpstreamPaths: [upstreamPath],
          ok: true,
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
