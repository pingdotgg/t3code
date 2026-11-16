// oxlint-disable effecttsgo/node-builtin-import -- Exercise the CLI with isolated executable fixtures.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { TRIAGE_PROMPT_FILE_NAME } from "@t2code/contracts";
import * as NetService from "@t2code/shared/Net";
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
  { commands: ["agy", "codex"], agent: "antigravity", command: "agy", model: "test-model" },
  { commands: ["agy"], agent: undefined, command: "agy", model: undefined },
  { commands: ["agy", "codex"], agent: "codex", command: "codex", model: "test-model" },
  { commands: ["agy", "codex", "claude"], agent: "claude", command: "claude", model: undefined },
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
  { answer: " 1 ", picked: "claude" },
  { answer: "CLAUDE", picked: "claude" },
  { answer: "1.5", picked: undefined },
  { answer: "1x", picked: undefined },
  { answer: "2codex", picked: undefined },
  { answer: "3", picked: undefined },
])("the agent picker reads $answer as $picked", ({ answer, picked }) => {
  expect(matchAgentAnswer([{ id: "claude" }, { id: "codex" }], answer)?.id).toBe(picked);
});

it.effect.each([
  { label: "Ctrl+C", key: "\x03" },
  { label: "Ctrl+D", key: "\x04" },
  { label: "an invalid choice and Ctrl+C", key: "9\r\x03" },
  { label: "an invalid choice and Ctrl+D", key: "9\r\x04" },
])("returns undefined when the agent picker is cancelled with $label", ({ key }) =>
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

it.effect.each([
  { label: "no answer", lines: [], picked: undefined },
  { label: "an invalid answer", lines: ["99\n"], picked: undefined },
  { label: "an invalid answer and then a valid one", lines: ["9\n", "2\n"], picked: "codex" },
])("the agent picker returns $picked when input ends after $label", ({ lines, picked }) =>
  Effect.gen(function* () {
    const input = NodeStream.Readable.from(lines.map((line) => Promise.resolve(line)));

    const agent = yield* pickAgent(
      [
        { id: "claude", label: "Claude Code" },
        { id: "codex", label: "Codex" },
      ],
      input,
      new NodeStream.PassThrough(),
    );

    assert.strictEqual(agent?.id, picked);
  }),
);

it.live(
  "requires an explicit choice when Codex and Antigravity are installed without a terminal",
  () =>
    Effect.promise(async () => {
      await using setup = await fixture(["agy", "codex"]);
      const result = await setup.run([]);
      expect(result.code).toBe(1);
      expect(result.stdout + result.stderr).toContain("--agent antigravity");
      expect(result.stdout + result.stderr).toContain("--agent codex");
      expect(result.stdout + result.stderr).not.toContain("Starting");
      await expect(NodeFSP.stat(setup.record)).rejects.toMatchObject({ code: "ENOENT" });
    }),
);

it.live("reports the missing agy executable when Antigravity is explicitly requested", () =>
  Effect.promise(async () => {
    await using setup = await fixture(["codex"]);
    const result = await setup.run(["--agent", "antigravity"]);
    expect(result.code).toBe(1);
    expect(result.stdout + result.stderr).toContain(
      "`agy` is not installed or was not found on PATH.",
    );
    await expect(NodeFSP.stat(setup.record)).rejects.toMatchObject({ code: "ENOENT" });
  }),
);

const FAILING_AGENT_POSIX = `#!/bin/sh
echo "Error: There is not enough space on the disk. (os error 112)" >&2
exit 1
`;
const FAILING_AGENT_WINDOWS = `@echo Error: There is not enough space on the disk. (os error 112) 1>&2
@exit /b 1
`;

it.live("a failed agent launch points at the prompt it could not run", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t2-triage-cli-" });
    const binDir = yield* fs.makeTempDirectoryScoped({ prefix: "t2-triage-bin-" });
    const codexHome = NodePath.join(baseDir, "codex-home");
    NodeFS.writeFileSync(NodePath.join(binDir, "codex"), FAILING_AGENT_POSIX, { mode: 0o755 });
    NodeFS.writeFileSync(NodePath.join(binDir, "codex.cmd"), FAILING_AGENT_WINDOWS);
    yield* Effect.acquireRelease(
      // PATH holds only the fake agent, so a broken fixture can never fall through to a real codex.
      Effect.sync(() => {
        vi.stubEnv("PATH", binDir);
        vi.stubEnv("CODEX_HOME", codexHome);
      }),
      () => Effect.sync(() => vi.unstubAllEnvs()),
    );
    const previousExitCode = process.exitCode;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        process.exitCode = previousExitCode;
      }),
    );

    yield* Command.runWith(cli, { version: "0.0.0" })([
      "triage",
      "--agent",
      "codex",
      "--base-dir",
      baseDir,
    ]);
    const output = (yield* TestConsole.logLines).join("\n");

    assert.equal(process.exitCode, 1);
    const promptFilePath = NodeFS.readdirSync(baseDir, { recursive: true, encoding: "utf8" })
      .filter((entry) => NodePath.basename(entry) === TRIAGE_PROMPT_FILE_NAME)
      .map((entry) => NodePath.join(baseDir, entry))[0];
    assert.isDefined(promptFilePath);
    assert.include(output, promptFilePath);
    assert.include(output, buildTriageLaunchPrompt(promptFilePath));
    assert.include(output, NodePath.join(NodePath.dirname(promptFilePath), "context.md"));
    assert.include(output, `Codex keeps its state in ${codexHome}.`);
    assert.include(output, "set CODEX_HOME to a folder on another drive");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, TestConsole.layer),
    ),
  ),
);

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "starts an agent found through a relative PATH entry from the session directory",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const binDir = yield* fs.makeTempDirectoryScoped({ prefix: "t2-triage-bin-" });
      // Relative to this process, as an entry like "." is to the server that checked it.
      const relativeBinDir = NodePath.relative(process.cwd(), binDir);
      // Nested deeper than the entry climbs, so from the session directory it leads nowhere.
      const climbs = relativeBinDir.split(NodePath.sep).filter((part) => part === "..").length;
      const baseDir = NodePath.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "t2-triage-cli-" }),
        ...Array.from({ length: climbs }, () => "nested"),
      );
      NodeFS.mkdirSync(baseDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(binDir, "codex"), FAILING_AGENT_POSIX, { mode: 0o755 });
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          vi.stubEnv("PATH", relativeBinDir);
          vi.stubEnv("CODEX_HOME", NodePath.join(baseDir, "codex-home"));
        }),
        () => Effect.sync(() => vi.unstubAllEnvs()),
      );
      const previousExitCode = process.exitCode;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          process.exitCode = previousExitCode;
        }),
      );

      yield* Command.runWith(cli, { version: "0.0.0" })([
        "triage",
        "--agent",
        "codex",
        "--base-dir",
        baseDir,
      ]);

      // The fake agent ran and exited 1, rather than failing to start.
      assert.equal(process.exitCode, 1);
      assert.include((yield* TestConsole.logLines).join("\n"), "Codex exited with code 1.");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, TestConsole.layer),
      ),
    ),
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
