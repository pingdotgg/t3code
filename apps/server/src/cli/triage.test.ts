// oxlint-disable effecttsgo/node-builtin-import -- Exercise the CLI with isolated executable fixtures.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";

import { assert, it } from "@effect/vitest";
import { TRIAGE_PROMPT_FILE_NAME } from "@t2code/contracts/server";
import * as HostProcess from "@t2code/shared/HostProcess";
import * as Effect from "effect/Effect";
import { expect } from "vite-plus/test";
import { hostShellWord } from "./invocation.ts";
import { matchAgentAnswer, pickAgent } from "./triage.ts";

const cliPath = NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url));

async function fixture(commands: ReadonlyArray<string>) {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t2-triage-"));
  const bin = NodePath.join(root, "bin");
  const record = NodePath.join(root, "launch.json");
  await NodeFSP.mkdir(bin);
  const script = NodePath.join(root, "agent.cjs");
  await NodeFSP.writeFile(
    script,
    `require("node:fs").writeFileSync(process.env.TRIAGE_TEST_RECORD, JSON.stringify({ command: process.argv[2], args: process.argv.slice(3), cwd: process.cwd() }));`,
  );
  for (const command of commands) {
    const windows = HostProcess.Platform.defaultValue() === "win32";
    const executable = NodePath.join(bin, windows ? `${command}.cmd` : command);
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    await NodeFSP.writeFile(
      executable,
      windows
        ? `@"${process.execPath}" "${script}" ${command} %*\r\n`
        : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} ${quote(command)} "$@"\n`,
      { mode: 0o755 },
    );
  }
  return {
    root,
    record,
    run: (args: ReadonlyArray<string>) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = NodeChildProcess.spawn(
          process.execPath,
          [cliPath, "triage", "--base-dir", NodePath.join(root, "home with spaces"), ...args],
          {
            env: {
              ...process.env,
              PATH: bin,
              TRIAGE_TEST_RECORD: record,
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (data) => (stdout += String(data)));
        child.stderr.on("data", (data) => (stderr += String(data)));
        child.once("error", reject);
        child.once("close", (code) => resolve({ code, stdout, stderr }));
      }),
    async [Symbol.asyncDispose]() {
      await NodeFSP.rm(root, { recursive: true, force: true });
    },
  };
}

it.live.each([
  { commands: ["agy"], agent: undefined, command: "agy", model: undefined },
  { commands: ["agy", "codex"], agent: "codex", command: "codex", model: "test-model" },
])(
  "launches $command with the triage prompt (agent=$agent, model=$model)",
  ({ commands, agent, command, model }) =>
    Effect.promise(async () => {
      await using setup = await fixture(commands);
      const result = await setup.run([
        ...(agent === undefined ? [] : ["--agent", agent]),
        ...(model === undefined ? [] : ["--model", model]),
      ]);
      expect(result.code, result.stdout + result.stderr).toBe(0);
      const launch = JSON.parse(await NodeFSP.readFile(setup.record, "utf8")) as {
        command: string;
        args: string[];
        cwd: string;
      };
      expect(launch.command).toBe(command);
      expect(launch.args.slice(0, -1)).toEqual([
        ...(model === undefined ? [] : ["--model", model]),
        ...(command === "agy" ? ["--prompt-interactive"] : []),
      ]);
      expect(launch.args.at(-1)).toContain(NodePath.join(launch.cwd, "triage-playbook.md"));
      expect(
        await NodeFSP.readFile(NodePath.join(launch.cwd, "triage-playbook.md"), "utf8"),
      ).toContain("context.md");
    }),
);

it.each([
  { answer: "2", picked: "codex" },
  { answer: "CLAUDE", picked: "claude" },
  { answer: "3", picked: undefined },
])("the agent picker reads $answer as $picked", ({ answer, picked }) => {
  expect(matchAgentAnswer([{ id: "claude" }, { id: "codex" }], answer)?.id).toBe(picked);
});

it.effect.each([{ label: "Ctrl+C", key: "\x03" }])(
  "returns undefined when the agent picker is cancelled with $label",
  ({ key }) =>
    Effect.gen(function* () {
      const input = new NodeStream.PassThrough();
      const output = Object.assign(new NodeStream.PassThrough(), { isTTY: true });
      output.once("data", () => input.write(key));

      const picked = yield* pickAgent(
        [
          { id: "claude", label: "Claude Code" },
          { id: "codex", label: "Codex" },
        ],
        input,
        output,
      );

      assert.isUndefined(picked);
    }),
);

it.live(
  "requires an explicit choice when Codex and Antigravity are installed without a terminal",
  () =>
    Effect.promise(async () => {
      await using setup = await fixture(["agy", "codex"]);
      const result = await setup.run(["--model", "test model"]);
      const output = result.stdout + result.stderr;
      expect(result.code).toBe(1);
      const rerun = (agent: string) =>
        [
          "triage",
          "--base-dir",
          NodePath.join(setup.root, "home with spaces"),
          "--agent",
          agent,
          "--model",
          "test model",
        ]
          .map((word, index) =>
            index === 0 ? word : hostShellWord(HostProcess.Platform.defaultValue(), word),
          )
          .join(" ");
      expect(output).toContain(rerun("antigravity"));
      expect(output).toContain(rerun("codex"));
      expect(output).not.toContain("--agent claude");
      expect(output).toContain(TRIAGE_PROMPT_FILE_NAME);
      expect(output).not.toContain("Starting");
      expect(output).not.toContain("ERROR (");
      await expect(NodeFSP.stat(setup.record)).rejects.toMatchObject({ code: "ENOENT" });
    }),
);

it.effect("reports the version the running server recorded, not the CLI's", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const statePath = path.join(
      yield* fs.makeTempDirectoryScoped({ prefix: "t2-triage-" }),
      "server-runtime.json",
    );
    const state = yield* makePersistedServerRuntimeState({
      config: { host: undefined, devUrl: undefined },
      port: 3772,
    });
    yield* persistServerRuntimeState({ path: statePath, state });

    assert.equal(
      yield* describeServerProcess(statePath),
      `running (pid ${String(process.pid)}, http://127.0.0.1:3772, version ${packageJson.version})`,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("says the server version is unknown when the state file has none", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const statePath = path.join(
      yield* fs.makeTempDirectoryScoped({ prefix: "t2-triage-" }),
      "server-runtime.json",
    );
    yield* fs.writeFileString(
      statePath,
      JSON.stringify({
        version: 1,
        pid: process.pid,
        port: 3772,
        origin: "http://127.0.0.1:3772",
        startedAt: "2026-09-24T00:08:56.777Z",
      }),
    );

    assert.equal(
      yield* describeServerProcess(statePath),
      `running (pid ${String(process.pid)}, http://127.0.0.1:3772, version not recorded)`,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
