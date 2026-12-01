import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { liveDispatchRunIn } from "./checkoutInUse.ts";

// Only the start token is read from /proc, which exists on Linux alone.
const hasProc = HostProcess.Platform.defaultValue() === "linux";

/** The pid of a process that has already exited, so nothing can be running under it. */
const exitedPid = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(ChildProcess.make(process.execPath, ["-e", ""]));
  yield* child.exitCode;
  return Number(child.pid);
}).pipe(Effect.scoped);

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-in-use-" }));
  const checkout = path.join(root, "repo");
  const initiativesDir = path.join(root, "initiatives");
  yield* fs.makeDirectory(path.join(checkout, ".claude", "work"), { recursive: true });
  yield* fs.makeDirectory(path.join(initiativesDir, ".live"), { recursive: true });
  const write = (file: string, content: unknown) =>
    fs.writeFileString(file, typeof content === "string" ? content : JSON.stringify(content));
  return {
    root,
    checkout,
    initiativesDir,
    check: (target = checkout) => liveDispatchRunIn({ checkout: target, initiativesDir }),
    wave: (name: string, content: unknown) =>
      write(path.join(checkout, ".claude", "work", name), content),
    initiative: (slug: string, content: unknown) =>
      write(path.join(initiativesDir, ".live", `${slug}.json`), content),
    fs,
    path,
  };
});

const provide = Effect.provide(NodeServices.layer);

it.effect("a wave run whose process is alive holds the checkout", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.wave("wave-run-1.json.alive", { pid: process.pid });
      const found = yield* f.check();
      expect(found?.reason).toContain("A dispatch wave is running in this checkout");
      expect(found?.reason).toContain(`pid ${process.pid}`);
    }),
  ).pipe(provide),
);

it.effect("a wave marker whose process exited is stale and holds nothing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.wave("wave-run-1.json.alive", { pid: yield* exitedPid });
      expect(yield* f.check()).toBeNull();
    }),
  ).pipe(provide),
);

it.effect("a live marker is found after a stale one in the same directory", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.wave("wave-run-1.json.alive", { pid: yield* exitedPid });
      yield* f.wave("wave-run-2.json.alive", { pid: process.pid });
      expect((yield* f.check())?.reason).toContain(`pid ${process.pid}`);
    }),
  ).pipe(provide),
);

it.effect.skipIf(!hasProc)(
  "a reused pid does not count: the marker's start token must match the process",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture;
        const stat = yield* f.fs.readFileString("/proc/self/stat");
        // Field 22 follows the parenthesised name, which may itself hold spaces.
        const startToken = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]!;
        yield* f.wave("wave-run-1.json.alive", {
          pid: process.pid,
          startToken: `${startToken}0`,
        });
        expect(yield* f.check()).toBeNull();
        yield* f.wave("wave-run-1.json.alive", { pid: process.pid, startToken });
        expect((yield* f.check())?.reason).toContain(`pid ${process.pid}`);
      }),
    ).pipe(provide),
);

it.effect("files that are not wave liveness markers, or are malformed, hold nothing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const f = yield* fixture;
      const alive = { pid: process.pid };
      yield* f.wave("wave-run-1.json", alive);
      yield* f.wave("session.json", alive);
      yield* f.wave("wave-run-2.json.alive.bak", alive);
      yield* f.wave("wave-run-3.json.alive", "{not json");
      yield* f.wave("wave-run-4.json.alive", { leg: "gate" });
      yield* f.wave("wave-run-5.json.alive", { pid: 0 });
      yield* f.wave("wave-run-6.json.alive", { pid: -process.pid });
      yield* f.wave("wave-run-7.json.alive", { pid: 1.5 });
      yield* f.wave("wave-run-8.json.alive", { pid: String(process.pid) });
      expect(yield* f.check()).toBeNull();
    }),
  ).pipe(provide),
);

it.effect("a checkout with no work directory, or one that does not exist, holds nothing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const f = yield* fixture;
      const bare = f.path.join(f.root, "bare");
      yield* f.fs.makeDirectory(bare);
      expect(yield* f.check(bare)).toBeNull();
      expect(yield* f.check(f.path.join(f.root, "missing"))).toBeNull();
    }),
  ).pipe(provide),
);

it.effect("a wave marker in another checkout does not hold this one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const f = yield* fixture;
      const other = f.path.join(f.root, "other");
      yield* f.fs.makeDirectory(f.path.join(other, ".claude", "work"), { recursive: true });
      yield* f.fs.writeFileString(
        f.path.join(other, ".claude", "work", "wave-run-1.json.alive"),
        JSON.stringify({ pid: process.pid }),
      );
      expect(yield* f.check()).toBeNull();
      expect(yield* f.check(other)).not.toBeNull();
    }),
  ).pipe(provide),
);

it.effect("an open initiative whose orchestrator is alive holds its cwd", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.initiative("big-refactor", {
        orchestratorPid: process.pid,
        orchestratorCwd: f.checkout,
        closed: false,
      });
      const found = yield* f.check();
      expect(found?.reason).toContain("big-refactor");
      expect(found?.reason).toContain(`pid ${process.pid}`);
    }),
  ).pipe(provide),
);

it.effect("an initiative with no closed flag is open", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.initiative("no-flag", {
        orchestratorPid: process.pid,
        orchestratorCwd: f.checkout,
      });
      expect((yield* f.check())?.reason).toContain("no-flag");
    }),
  ).pipe(provide),
);

it.effect("an orchestrator in a subdirectory of the checkout holds it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const f = yield* fixture;
      // A directory name that merely begins with two dots is still inside.
      const sub = f.path.join(f.checkout, "..packages", "app");
      yield* f.fs.makeDirectory(sub, { recursive: true });
      yield* f.initiative("sub", { orchestratorPid: process.pid, orchestratorCwd: sub });
      expect((yield* f.check())?.reason).toContain("sub");
    }),
  ).pipe(provide),
);

it.effect("an orchestrator reached through a symlink holds the real checkout", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const f = yield* fixture;
      const link = f.path.join(f.root, "repo-link");
      yield* f.fs.symlink(f.checkout, link);
      yield* f.initiative("linked", { orchestratorPid: process.pid, orchestratorCwd: link });
      expect((yield* f.check())?.reason).toContain("linked");
    }),
  ).pipe(provide),
);

it.effect("an initiative that is closed, dead or elsewhere holds nothing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const f = yield* fixture;
      const sibling = `${f.checkout}-other`;
      yield* f.fs.makeDirectory(sibling);
      yield* f.initiative("closed", {
        orchestratorPid: process.pid,
        orchestratorCwd: f.checkout,
        closed: true,
      });
      yield* f.initiative("dead", {
        orchestratorPid: yield* exitedPid,
        orchestratorCwd: f.checkout,
        closed: false,
      });
      // A directory whose name merely starts with the checkout's is not inside it.
      yield* f.initiative("sibling", { orchestratorPid: process.pid, orchestratorCwd: sibling });
      yield* f.initiative("parent", { orchestratorPid: process.pid, orchestratorCwd: f.root });
      yield* f.initiative("no-pid", { orchestratorCwd: f.checkout });
      yield* f.initiative("no-cwd", { orchestratorPid: process.pid });
      yield* f.initiative("malformed", "{not json");
      yield* f.initiative("wrong-type", { orchestratorPid: "1", orchestratorCwd: f.checkout });
      yield* f.fs.writeFileString(
        f.path.join(f.initiativesDir, ".live", "notes.txt"),
        JSON.stringify({ orchestratorPid: process.pid, orchestratorCwd: f.checkout }),
      );
      expect(yield* f.check()).toBeNull();
    }),
  ).pipe(provide),
);

it.effect("a missing initiatives directory holds nothing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const f = yield* fixture;
      const found = yield* liveDispatchRunIn({
        checkout: f.checkout,
        initiativesDir: f.path.join(f.root, "no-such-dir"),
      });
      expect(found).toBeNull();
    }),
  ).pipe(provide),
);

const withoutProc = (fs: FileSystem.FileSystem): FileSystem.FileSystem => ({
  ...fs,
  exists: (target) => (target.startsWith("/proc") ? Effect.succeed(false) : fs.exists(target)),
});

it.effect("with no /proc, a wave marker whose process exited holds nothing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.wave("wave-run-1.json.alive", { pid: yield* exitedPid });
      yield* f.wave("wave-run-2.json.alive", { pid: yield* exitedPid, startToken: "1700000000.5" });
      const found = yield* f
        .check()
        .pipe(Effect.provideService(FileSystem.FileSystem, withoutProc(f.fs)));
      expect(found).toBeNull();
    }),
  ).pipe(provide),
);

it.effect("with no /proc, a wave marker whose process is running still holds the checkout", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.wave("wave-run-1.json.alive", { pid: process.pid, startToken: "1700000000.5" });
      const found = yield* f
        .check()
        .pipe(Effect.provideService(FileSystem.FileSystem, withoutProc(f.fs)));
      expect(found?.reason).toContain(`pid ${process.pid}`);
    }),
  ).pipe(provide),
);

it.effect("with no /proc, an initiative whose orchestrator exited holds nothing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.initiative("gone", {
        orchestratorPid: yield* exitedPid,
        orchestratorCwd: f.checkout,
      });
      const found = yield* f
        .check()
        .pipe(Effect.provideService(FileSystem.FileSystem, withoutProc(f.fs)));
      expect(found).toBeNull();
    }),
  ).pipe(provide),
);
