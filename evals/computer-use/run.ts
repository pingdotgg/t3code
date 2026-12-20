// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-timers, effecttsgo/global-fetch -- Standalone benchmark runner that drives real apps on this Mac.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadlinePromises from "node:readline/promises";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
const bin = NodePath.join(repoRoot, "apps/server/src/bin.ts");

interface Task {
  readonly id: string;
  readonly app: string;
  readonly kind: string;
  readonly prompt: string;
  readonly answer?: string;
  readonly setup: string;
  readonly check: string;
  readonly cleanup: string;
}

const { values: flags } = NodeUtil.parseArgs({
  options: {
    arm: { type: "string", default: "t3" },
    provider: { type: "string", default: "claudeAgent" },
    model: { type: "string", default: "claude-opus-5-5" },
    case: { type: "string" },
    samples: { type: "string", default: "1" },
    out: { type: "string" },
    port: { type: "string", default: "17890" },
    socket: { type: "string" },
  },
});
if (flags.out === undefined) throw new Error("Pass --out <directory>.");
const out = NodePath.resolve(flags.out);
NodeFS.mkdirSync(out, { recursive: true });
const benchDir = NodePath.join(NodeOS.homedir(), ".t3/scratch/computer-use-bench");

const tasks = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "tasks.ndjson"), "utf8")
  .split("\n")
  .filter((line) => line.trim() !== "")
  .map((line) => JSON.parse(line) as Task)
  .filter((task) => flags.case === undefined || flags.case.split(",").includes(task.id));

// The agent must work through the app, not around it: a shell `mv` would pass a Finder task.
const PROMPT_PREFIX =
  "Do this through the app's own interface with the computer_* tools. Don't use the shell, AppleScript or other scripts to do the task itself.\n\n";

const SHELL_DOES_WORK =
  /\b(mv|cp|rm|touch|mkdir|osascript|tee|perl|python3?|node|ruby|sed -i|open)\b|[^2&]>/;

const sh = async (script: string) => {
  if (script.trim() === "") return { ok: true, output: "" };
  try {
    const { stdout, stderr } = await exec("/bin/bash", ["-c", script], {
      env: { ...process.env, BENCH_DIR: benchDir },
    });
    return { ok: true, output: (stdout + stderr).trim() };
  } catch (cause) {
    return { ok: false, output: String((cause as { stderr?: string }).stderr ?? cause).trim() };
  }
};

/** Samples the frontmost app; T3 Code's own background delivery should never change it. */
const watchFrontmost = () => {
  const timeline: Array<{ readonly atMs: number; readonly app: string }> = [];
  const started = Date.now();
  let stopped = false;
  const tick = async () => {
    while (!stopped) {
      try {
        const asn = (await exec("lsappinfo", ["front"])).stdout.trim();
        const name = (await exec("lsappinfo", ["info", "-only", "name", asn])).stdout;
        const app = /^"([^"]*)"/.exec(name.trim())?.[1] ?? name.trim();
        if (timeline.at(-1)?.app !== app) timeline.push({ atMs: Date.now() - started, app });
      } catch {
        // A sample can race an app quitting; the next one catches up.
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  };
  const done = tick();
  return async () => {
    stopped = true;
    await done;
    return timeline;
  };
};

const findDriverSocket = async () => {
  if (flags.socket !== undefined) return flags.socket;
  const { stdout } = await exec("ps", ["-axo", "command"]);
  const line = stdout
    .split("\n")
    .find((l) => l.includes("cua-driver serve --embedded") && l.includes("com.t3tools.t3code "));
  const socket = line === undefined ? undefined : /--socket (\S+)/.exec(line)?.[1];
  if (socket === undefined)
    throw new Error(
      "No running T3 Code driver found. Open T3 Code with Computer Use on, or pass --socket.",
    );
  return socket;
};

const startServer = async (baseDir: string) => {
  NodeFS.mkdirSync(NodePath.join(baseDir, "userdata"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(baseDir, "userdata/settings.json"),
    JSON.stringify({ enableCua: true, computerDefaultPreset: "full" }, null, 2),
  );
  const socket = await findDriverSocket();
  const server: NodeChildProcess.ChildProcess = NodeChildProcess.spawn(
    process.execPath,
    [
      bin,
      "serve",
      "--base-dir",
      baseDir,
      "--host",
      "127.0.0.1",
      "--port",
      flags.port!,
      "--no-browser",
    ],
    {
      env: { ...process.env, T3CODE_CUA_DRIVER_SOCKET: socket },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${flags.port}/`);
      if (res.ok) break;
    } catch {
      // Not listening yet.
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  NodeFS.mkdirSync(benchDir, { recursive: true });
  await exec(process.execPath, [bin, "project", "add", "--base-dir", baseDir, benchDir]).catch(
    () => undefined,
  );
  return server;
};

const cli = async (baseDir: string, args: ReadonlyArray<string>) => {
  const { stdout } = await exec(
    process.execPath,
    [bin, "thread", ...args, "--base-dir", baseDir, "--json"],
    {
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  return JSON.parse(stdout) as Record<string, unknown>;
};

/** Tool calls by name, read from the runner's own server database. */
const toolCalls = (baseDir: string, threadId: string) => {
  const db = new NodeSqlite.DatabaseSync(NodePath.join(baseDir, "userdata/statev2.sqlite"), {
    readOnly: true,
  });
  try {
    const rows = db
      .prepare(
        "select payload_json from orchestration_v2_projection_turn_items where thread_id = ? and type in ('dynamic_tool','command_execution') order by ordinal",
      )
      .all(threadId) as Array<{ payload_json: string }>;
    const counts: Record<string, number> = {};
    const shellCommands: Array<string> = [];
    for (const row of rows) {
      const payload = JSON.parse(row.payload_json) as {
        toolName?: string;
        input?: unknown;
        title?: string;
      };
      // T3's own workspace step, not the agent's.
      if (payload.title === "Workspace ready") continue;
      const isShell = payload.toolName === undefined && typeof payload.input === "string";
      if (isShell) shellCommands.push(payload.input as string);
      const name = (payload.toolName ?? (isShell ? "shell" : "other")).replace(
        /^mcp__t3-code__/,
        "",
      );
      counts[name] = (counts[name] ?? 0) + 1;
    }
    return { counts, shellCommands };
  } finally {
    db.close();
  }
};

/** Claude Code's transcript for the run: the newest session file in the project's folder. */
const claudeUsage = (startedAt: number) => {
  const dir = NodePath.join(
    NodeOS.homedir(),
    ".claude/projects",
    benchDir.replace(/[^A-Za-z0-9]/g, "-"),
  );
  if (!NodeFS.existsSync(dir)) return undefined;
  const file = NodeFS.readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => NodePath.join(dir, name))
    .filter((path) => NodeFS.statSync(path).mtimeMs >= startedAt)
    .sort((a, b) => NodeFS.statSync(b).mtimeMs - NodeFS.statSync(a).mtimeMs)[0];
  if (file === undefined) return undefined;
  const totals = { modelCalls: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
  const seen = new Set<string>();
  for (const line of NodeFS.readFileSync(file, "utf8").split("\n")) {
    if (!line.includes('"assistant"')) continue;
    const entry = JSON.parse(line) as {
      type?: string;
      message?: { id?: string; usage?: Record<string, number> };
    };
    const id = entry.message?.id;
    if (entry.type !== "assistant" || id === undefined || seen.has(id)) continue;
    seen.add(id);
    const usage = entry.message?.usage ?? {};
    totals.modelCalls += 1;
    totals.input += usage.input_tokens ?? 0;
    totals.cacheWrite += usage.cache_creation_input_tokens ?? 0;
    totals.cacheRead += usage.cache_read_input_tokens ?? 0;
    totals.output += usage.output_tokens ?? 0;
  }
  return totals;
};

const runT3 = async (task: Task, baseDir: string) => {
  const prompt = PROMPT_PREFIX + task.prompt.replaceAll("$BENCH_DIR", benchDir);
  const startedAt = Date.now();
  const stopWatch = watchFrontmost();
  let result: Record<string, unknown> = {};
  let error: string | undefined;
  try {
    result = await cli(baseDir, [
      "start",
      "--provider",
      flags.provider!,
      "--model",
      flags.model!,
      "--title",
      `bench ${task.id}`,
      "--wait",
      benchDir,
      prompt,
    ]);
  } catch (cause) {
    error = String((cause as { stderr?: string }).stderr ?? cause).slice(0, 2000);
    const parsed = /"threadId":"([^"]+)"/.exec(String((cause as { stdout?: string }).stdout ?? ""));
    if (parsed !== null) result = { threadId: parsed[1] };
  }
  const elapsedMs = Date.now() - startedAt;
  const frontmost = await stopWatch();
  const threadId = typeof result.threadId === "string" ? result.threadId : undefined;
  const text = JSON.stringify(result.text ?? result.reply ?? result.message ?? "");
  return {
    elapsedMs,
    frontmost,
    threadId,
    error,
    finalText: text.slice(0, 2000),
    ...(threadId === undefined
      ? { toolCalls: {}, shellCommands: [] as Array<string> }
      : (({ counts, shellCommands }) => ({ toolCalls: counts, shellCommands }))(
          toolCalls(baseDir, threadId),
        )),
    usage: flags.provider === "claudeAgent" ? claudeUsage(startedAt) : undefined,
  };
};

const runManual = async (task: Task) => {
  const rl = NodeReadlinePromises.createInterface({ input: process.stdin, output: process.stdout });
  console.log(
    `\n=== ${task.id} (${task.app})\nPaste this into the product under test:\n\n${task.prompt.replaceAll("$BENCH_DIR", benchDir)}\n`,
  );
  await rl.question("Press Enter the moment you send it… ");
  const startedAt = Date.now();
  const stopWatch = watchFrontmost();
  const answer = await rl.question(
    "Press Enter when the agent says it is done (type its answer first, if the task asks for one): ",
  );
  rl.close();
  return { elapsedMs: Date.now() - startedAt, frontmost: await stopWatch(), finalText: answer };
};

const rows: Array<Record<string, unknown>> = [];
const baseDir = NodePath.join(out, "server");
const server = flags.arm === "t3" ? await startServer(baseDir) : undefined;
try {
  for (const task of tasks) {
    for (let sample = 0; sample < Number(flags.samples); sample++) {
      NodeFS.rmSync(benchDir, { recursive: true, force: true });
      NodeFS.mkdirSync(benchDir, { recursive: true });
      const setup = await sh(task.setup);
      const run = flags.arm === "t3" ? await runT3(task, baseDir) : await runManual(task);
      const check = await sh(task.check);
      const answered =
        task.answer === undefined ||
        String(run.finalText)
          .replace(/[^0-9]/g, "")
          .includes(task.answer);
      await sh(task.cleanup);
      // Reading a file back is fine; a command that could have done the task itself is not.
      const shellUsed =
        "shellCommands" in run
          ? (run.shellCommands as Array<string>).filter((command) => SHELL_DOES_WORK.test(command))
              .length
          : 0;
      const row = {
        id: task.id,
        app: task.app,
        kind: task.kind,
        arm: flags.arm,
        model: flags.arm === "t3" ? flags.model : undefined,
        sample,
        pass: setup.ok && check.ok && answered && shellUsed === 0,
        checkPassed: check.ok,
        answered,
        setupError: setup.ok ? undefined : setup.output,
        shellUsed,
        focusSteals: run.frontmost.filter((entry) => entry.app === task.app).length,
        ...run,
      };
      rows.push(row);
      NodeFS.writeFileSync(
        NodePath.join(out, "results.jsonl"),
        rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      );
      console.log(
        `${task.id} #${sample}: ${row.pass ? "pass" : "FAIL"} in ${(row.elapsedMs / 1000).toFixed(1)} s, focus steals ${row.focusSteals}`,
      );
    }
  }
} finally {
  server?.kill();
}

const fmt = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const lines = [
  `# Computer use bench: ${flags.arm}${flags.arm === "t3" ? ` (${flags.model})` : ""}`,
  "",
  "| Task | Pass | Time | computer_act | Other tools | Model calls | Tokens in (cache read / write) | Out | Focus steals |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ...rows.map((row) => {
    const calls = (row.toolCalls ?? {}) as Record<string, number>;
    const usage = row.usage as ReturnType<typeof claudeUsage>;
    const other = Object.entries(calls)
      .filter(([name]) => name !== "computer_act")
      .reduce((sum, [, n]) => sum + n, 0);
    return `| ${row.id} | ${row.pass ? "yes" : "no"} | ${fmt(row.elapsedMs as number)} | ${calls.computer_act ?? "-"} | ${other || "-"} | ${usage?.modelCalls ?? "-"} | ${usage ? `${Math.round(usage.cacheRead / 1000)}k / ${Math.round(usage.cacheWrite / 1000)}k` : "-"} | ${usage ? `${(usage.output / 1000).toFixed(1)}k` : "-"} | ${row.focusSteals} |`;
  }),
];
NodeFS.writeFileSync(NodePath.join(out, "summary.md"), lines.join("\n") + "\n");
console.log("\n" + lines.join("\n"));
