// oxlint-disable effecttsgo/node-builtin-import -- Exercise the CLI with isolated executable fixtures.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeURL from "node:url";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { expect } from "vite-plus/test";
import { matchAgentAnswer, pickAgent } from "./triage.ts";

const cliPath = NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url));

async function fixture(commands: ReadonlyArray<string>) {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-triage-"));
  const bin = NodePath.join(root, "bin");
  const record = NodePath.join(root, "launch.json");
  await NodeFSP.mkdir(bin);
  const script = NodePath.join(root, "agent.cjs");
  await NodeFSP.writeFile(
    script,
    `require("node:fs").writeFileSync(process.env.TRIAGE_TEST_RECORD, JSON.stringify({ command: process.argv[2], args: process.argv.slice(3), cwd: process.cwd(), codexHome: process.env.CODEX_HOME }));`,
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
    run: (args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = NodeChildProcess.spawn(
          process.execPath,
          [cliPath, "triage", "--base-dir", NodePath.join(root, "home with spaces"), ...args],
          {
            cwd: root,
            env: {
              ...process.env,
              PATH: bin,
              TRIAGE_TEST_RECORD: record,
              ...env,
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

it.live("keeps a relative CODEX_HOME anchored to the caller", () =>
  Effect.promise(async () => {
    await using setup = await fixture(["codex"]);
    const relativeHome = "local profile";
    await NodeFSP.mkdir(NodePath.join(setup.root, relativeHome));
    const result = await setup.run(["--agent", "codex"], {
      CODEX_HOME: relativeHome,
    });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const { codexHome } = JSON.parse(await NodeFSP.readFile(setup.record, "utf8"));
    expect(NodePath.isAbsolute(codexHome)).toBe(true);
    expect(await NodeFSP.realpath(codexHome)).toBe(
      await NodeFSP.realpath(NodePath.join(setup.root, relativeHome)),
    );
  }),
);

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "passes an absolute CODEX_HOME through a symlink unchanged",
  () =>
    Effect.promise(async () => {
      await using setup = await fixture(["codex"]);
      await NodeFSP.mkdir(NodePath.join(setup.root, "account", "bin"), { recursive: true });
      await NodeFSP.mkdir(NodePath.join(setup.root, "account", "profile"));
      await NodeFSP.symlink(
        NodePath.join(setup.root, "account", "bin"),
        NodePath.join(setup.root, "current"),
      );
      const codexHome = `${setup.root}/current/../profile`;
      const result = await setup.run(["--agent", "codex"], { CODEX_HOME: codexHome });
      expect(result.code, result.stdout + result.stderr).toBe(0);
      const launch = JSON.parse(await NodeFSP.readFile(setup.record, "utf8"));
      expect(launch.codexHome).toBe(codexHome);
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
