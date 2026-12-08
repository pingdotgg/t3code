import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { DEFAULT_TERMINAL_ID, ThreadId } from "@t3tools/contracts";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { expect } from "vite-plus/test";
import * as ProcessRunner from "../processRunner.ts";
import { makeWithOptions } from "./Manager.ts";

const node = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const services = Layer.mergeAll(node, ProcessRunner.layer.pipe(Layer.provide(node)));

const createManager = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const shell = { spawned: 0, cwd: cwd as string | null };
  const manager = yield* makeWithOptions({
    logsDir: cwd,
    processKillGraceMs: 0,
    ptyAdapter: {
      spawn: () =>
        Effect.sync(() => ({
          pid: 9000 + shell.spawned++,
          write: () => {},
          resize: () => {},
          kill: () => {},
          onData: () => () => {},
          onExit: () => () => {},
        })),
    },
    foregroundProcessGroup: (pid) => Effect.succeed(pid),
    shellCwd: () => Effect.sync(() => shell.cwd),
  }).pipe(Effect.provideService(SpawnExecutableResolution, (command) => command));
  const target = { threadId: ThreadId.make("thread-1"), terminalId: DEFAULT_TERMINAL_ID };
  yield* manager.open({ ...target, cwd });
  const reuse = manager.open({ ...target, cwd, projectScript: true }).pipe(
    Effect.map((snapshot) => snapshot.pid),
    Effect.catchTags({
      TerminalNotReusableError: () => Effect.succeed("refused" as const),
    }),
  );
  return { manager, target, reuse, shell, sub: path.join(cwd, "sub") };
});

it.layer(services, { excludeTestServices: true })("project action terminal reuse", (it) => {
  it.effect("reuses a shell that only project actions and focus reports wrote to", () =>
    Effect.gen(function* () {
      const { manager, target, reuse } = yield* createManager;
      yield* manager.write({ ...target, data: " pnpm build\r", projectScript: true });
      yield* manager.write({ ...target, data: "\x1b[I\x1b[O" });
      expect(yield* reuse).toBe(9000);
    }),
  );

  it.effect("leaves a shell someone typed into running, with its directory unreadable", () =>
    Effect.gen(function* () {
      const { manager, target, reuse, shell } = yield* createManager;
      shell.cwd = null;
      yield* manager.write({ ...target, data: "cd sub\r" });
      expect(yield* reuse).toBe("refused");
      expect(shell.spawned).toBe(1);
    }),
  );

  it.effect("leaves a shell a project action ran in running when its directory is unreadable", () =>
    Effect.gen(function* () {
      const { manager, target, reuse, shell } = yield* createManager;
      shell.cwd = null;
      expect(yield* reuse).toBe(9000);
      yield* manager.write({ ...target, data: " cd sub\r", projectScript: true });
      expect(yield* reuse).toBe("refused");
      expect(shell.spawned).toBe(1);
    }),
  );

  it.effect("leaves a shell a project action moved running until it is back", () =>
    Effect.gen(function* () {
      const { manager, target, reuse, shell, sub } = yield* createManager;
      const launch = shell.cwd;
      yield* manager.write({ ...target, data: " cd sub\r", projectScript: true });
      shell.cwd = sub;
      expect(yield* reuse).toBe("refused");
      shell.cwd = launch;
      expect(yield* reuse).toBe(9000);
      expect(shell.spawned).toBe(1);
    }),
  );
});
