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
      const shell = yield* makeAntigravitySessionShell({
        directory,
        sessionsDirectory: `${directory}/private`,
        environment: { PATH },
      });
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

  it.effect.skipIf(windowsHost)("keeps credentials out of the folder a sandbox can read", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped();
      const directory = `${root}/shells`;
      const sessionsDirectory = `${root}/sessions`;
      const shell = yield* makeAntigravitySessionShell({
        directory,
        sessionsDirectory,
        environment: { PATH: "/usr/bin:/bin" },
      });
      yield* shell.setSessionEnvironment("one", {
        T3CODE_THREAD_ID: "one",
        T3_ACP_MCP_AUTHORIZATION: "Bearer secret",
      });
      const run = spawner.string(
        ChildProcess.make(
          "/usr/bin/env",
          ["sh", "-c", 'printf %s "$T3CODE_THREAD_ID|${T3_ACP_MCP_AUTHORIZATION-unset}"'],
          {
            env: { PATH: shell.environment.PATH, ANTIGRAVITY_ROOT_CONVERSATION_ID: "one" },
            extendEnv: false,
          },
        ),
      );
      expect(yield* run).toBe("one|Bearer secret");
      for (const entry of yield* fs.readDirectory(directory, { recursive: true })) {
        const file = `${directory}/${entry}`;
        if ((yield* fs.stat(file)).type !== "File") continue;
        expect(yield* fs.readFileString(file)).not.toContain("secret");
      }
      // Stands in for the sandbox, which refuses to read this folder.
      yield* fs.rename(sessionsDirectory, `${root}/closed`);
      expect(yield* run).toBe("one|unset");
      yield* fs.rename(`${root}/closed`, sessionsDirectory);
    }),
  );
});
