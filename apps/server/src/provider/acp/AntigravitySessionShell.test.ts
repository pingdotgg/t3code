import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeAntigravitySessionShell } from "./AntigravitySessionShell.ts";

// oxlint-disable-next-line t3code/no-global-process-runtime -- The shim only exists on POSIX hosts.
const windowsHost = process.platform === "win32";

layer(NodeServices.layer)("makeAntigravitySessionShell", (it) => {
  it.effect.skipIf(windowsHost)("gives each session's commands only that session's variables", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const directory = `${yield* fs.makeTempDirectoryScoped()}/it's here`;
      const PATH = "/usr/local/bin:/usr/bin:/bin";
      const shell = yield* makeAntigravitySessionShell({ directory, environment: { PATH } });
      yield* shell.setSessionEnvironment("one", { T3CODE_THREAD_ID: "it's $(one)" });
      yield* shell.setSessionEnvironment("two", { T3CODE_THREAD_ID: "two" });
      // As agy runs a command: it finds a shell on its own PATH, which can start with its own folder.
      const run = (session: string | undefined) =>
        spawner.string(
          ChildProcess.make(
            "/usr/bin/env",
            ["sh", "-c", 'printf %s "${T3CODE_THREAD_ID-unset}|$PATH|$1"', "sh", "an arg"],
            {
              env: {
                PATH: `/agy/bin:${shell.environment.PATH}`,
                ...(session === undefined ? {} : { ANTIGRAVITY_ROOT_CONVERSATION_ID: session }),
              },
              extendEnv: false,
            },
          ),
        );
      expect(yield* run("one")).toBe(`it's $(one)|/agy/bin:${PATH}|an arg`);
      expect(yield* run("two")).toBe(`two|/agy/bin:${PATH}|an arg`);
      expect(yield* run("three")).toBe(`unset|/agy/bin:${PATH}|an arg`);
      expect(yield* run(undefined)).toBe(`unset|/agy/bin:${PATH}|an arg`);
    }),
  );

  it.effect.skipIf(windowsHost)("runs the shims with the sh on PATH instead of /bin/sh", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tools = yield* fs.makeTempDirectoryScoped();
      yield* fs.symlink("/bin/sh", `${tools}/sh`);
      const shell = yield* makeAntigravitySessionShell({
        directory: yield* fs.makeTempDirectoryScoped(),
        environment: { PATH: tools },
      });
      // NixOS envfs resolves /bin/sh through the caller's PATH, where the shim itself comes first.
      const shim = yield* fs.readFileString(`${shell.environment.PATH?.split(":")[0]}/sh`);
      expect(shim.split("\n")[0]).toBe(`#!${tools}/sh`);
    }),
  );
});
