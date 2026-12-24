// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-timers, effecttsgo/global-fetch, t3code/no-global-process-runtime -- Standalone benchmark runner that drives real apps on this machine or a VM.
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
  /** Changes system settings or synced app data, so it only runs in a throwaway VM. */
  readonly vmOnly?: boolean;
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
    vm: { type: "string" },
    "ssh-port": { type: "string", default: "22" },
    /** A release build's `t3` to run instead of this checkout's server. */
    t3: { type: "string" },
    tasks: { type: "string" },
  },
});
if (flags.out === undefined) throw new Error("Pass --out <directory>.");
const out = NodePath.resolve(flags.out);
NodeFS.mkdirSync(out, { recursive: true });
const vm = flags.vm;
const sshOptions = ["-o", "BatchMode=yes", "-p", flags["ssh-port"]!];
// ssh forwards LANG and LC_* by default; a locale the target lacks prints a warning into every output.
const sshEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => name !== "LANG" && !name.startsWith("LC_")),
);
const ssh = (args: ReadonlyArray<string>, input?: string) =>
  new Promise<{ ok: boolean; output: string }>((resolve) => {
    const child = NodeChildProcess.spawn(
      "ssh",
      [...sshOptions, "-o", "StrictHostKeyChecking=accept-new", vm!, ...args],
      { stdio: ["pipe", "pipe", "pipe"], env: sshEnv },
    );
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("close", (code) => resolve({ ok: code === 0, output: output.trim() }));
    child.stdin.end(input ?? "");
  });
const linux =
  vm === undefined
    ? NodeOS.platform() === "linux"
    : // The last line: ssh can print locale warnings first.
      /(^|\n)Linux$/.test((await ssh(["uname", "-s"])).output);
// Windows runs the runner itself in the user's desktop session, so it is never a --vm target.
const windows = vm === undefined && NodeOS.platform() === "win32";
// The agent's project folder is always on this machine; the task's files live wherever the apps run.
const agentCwd = NodePath.join(NodeOS.homedir(), ".t3/scratch/computer-use-bench");
const benchDir =
  vm === undefined ? agentCwd : `${(await ssh(["echo $HOME"])).output}/computer-use-bench`;

const tasksFile =
  flags.tasks ??
  NodePath.join(
    import.meta.dirname,
    linux ? "tasks-linux.ndjson" : windows ? "tasks-windows.ndjson" : "tasks.ndjson",
  );
const tasks = NodeFS.readFileSync(tasksFile, "utf8")
  .split("\n")
  .filter((line) => line.trim() !== "")
  .map((line) => JSON.parse(line) as Task)
  .filter((task) => flags.case === undefined || flags.case.split(",").includes(task.id))
  .filter((task) => vm !== undefined || task.vmOnly !== true);

// The agent must work through the app, not around it: a shell `mv` would pass a Finder task.
const PROMPT_PREFIX =
  "Do this through the app's own interface with the computer_* tools. Don't use the shell or scripts to do the task itself. Nobody is watching, so don't ask questions: if you can't finish, say why and stop.\n\n";

const SHELL_DOES_WORK =
  /\b(mv|cp|rm|touch|mkdir|osascript|tee|perl|python3?|node|ruby|sed -i|open|xdg-open|xdotool|xfconf-query|gsettings|unzip|(Copy|Move|Remove|New|Rename|Set)-Item(Property)?|(Set|Add)-Content|Out-File|Start-Process|Expand-Archive|reg|ren|move|copy|del)\b|[^2&]>/;

const sh = async (script: string) => {
  if (script.trim() === "") return { ok: true, output: "" };
  if (vm !== undefined)
    return ssh(
      ["/bin/bash", "-s"],
      // The Linux desktop's display and session bus, for checks that read app settings.
      `export BENCH_DIR=${JSON.stringify(benchDir)}\n[ -f ~/session.env ] && . ~/session.env\n${script}\n`,
    );
  const [shell, ...shellArgs] = windows
    ? [
        "powershell.exe",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        `$ErrorActionPreference = 'Stop'\n${script}`,
      ]
    : ["/bin/bash", "-c", script];
  try {
    const { stdout, stderr } = await exec(shell!, shellArgs, {
      env: { ...process.env, BENCH_DIR: benchDir },
    });
    return { ok: true, output: (stdout + stderr).trim() };
  } catch (cause) {
    return { ok: false, output: String((cause as { stderr?: string }).stderr ?? cause).trim() };
  }
};

/**
 * Records every app activation, however brief: macOS's own notifications, or the X11 window
 * manager's active window on Linux. T3 Code's background delivery should never change it.
 */
const watchFrontmost = () => {
  const timeline: Array<{ readonly atMs: number; readonly app: string }> = [];
  const started = Date.now();
  const [command, ...args] = linux
    ? ["bash", "-s"]
    : windows
      ? [
          "powershell.exe",
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          NodePath.join(import.meta.dirname, "windows/frontmost.ps1"),
        ]
      : ["osascript", "-l", "JavaScript", "-"];
  const child =
    vm === undefined
      ? NodeChildProcess.spawn(command!, args, { stdio: ["pipe", "pipe", "ignore"] })
      : NodeChildProcess.spawn("ssh", [...sshOptions, vm, command!, ...args], {
          stdio: ["pipe", "pipe", "ignore"],
          env: sshEnv,
        });
  child.stdin.end(
    windows
      ? ""
      : NodeFS.readFileSync(
          NodePath.join(import.meta.dirname, linux ? "linux/frontmost.sh" : "frontmost.jxa"),
        ),
  );
  let buffered = "";
  child.stdout.on("data", (chunk) => {
    buffered += chunk;
    const lines = buffered.split(/\r?\n/);
    buffered = lines.pop() ?? "";
    for (const app of lines) if (app !== "") timeline.push({ atMs: Date.now() - started, app });
  });
  return async () => {
    child.kill();
    return timeline;
  };
};

const forwards: Array<NodeChildProcess.ChildProcess> = [];

/** Forwards the VM's driver socket to this Mac so the runner's server can attach to it. */
const forwardVmSocket = async (remote: string) => {
  const local = NodePath.join(out, "vm-driver.sock");
  NodeFS.rmSync(local, { force: true });
  const child = NodeChildProcess.spawn(
    "ssh",
    [...sshOptions, "-o", "ExitOnForwardFailure=yes", "-N", "-L", `${local}:${remote}`, vm!],
    { stdio: "ignore", env: sshEnv },
  );
  for (let i = 0; i < 40 && !NodeFS.existsSync(local); i++)
    await new Promise((r) => setTimeout(r, 250));
  if (!NodeFS.existsSync(local))
    throw new Error(`Could not forward the VM's driver socket ${remote}.`);
  forwards.push(child);
  return local;
};

const findDriverSocket = async () => {
  if (flags.socket !== undefined) return flags.socket;
  const { stdout } =
    vm === undefined
      ? await exec("ps", ["-axo", "command"])
      : await ssh(["ps", "-axo", "command"]).then(({ output }) => ({ stdout: output }));
  const line = stdout
    .split("\n")
    .find(
      (l) =>
        l.includes("cua-driver serve --embedded") && /com\.t3tools\.t3code(\.server)? /.test(l),
    );
  const socket = line === undefined ? undefined : /--socket (\S+)/.exec(line)?.[1];
  if (socket === undefined)
    throw new Error(
      "No running T3 Code driver found. Open T3 Code with Computer Use on, or pass --socket.",
    );
  return vm === undefined ? socket : forwardVmSocket(socket);
};

/** This checkout's server, or a release build's `t3` with `--t3`. */
const t3Command = (args: ReadonlyArray<string>) =>
  flags.t3 === undefined
    ? { file: process.execPath, args: [bin, ...args] }
    : { file: NodePath.resolve(flags.t3), args: [...args] };

const startServer = async (baseDir: string) => {
  NodeFS.mkdirSync(NodePath.join(baseDir, "userdata"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(baseDir, "userdata/settings.json"),
    JSON.stringify({ enableCua: true, computerDefaultPreset: "full" }, null, 2),
  );
  // On Windows the runner already runs in the user's session, so the server starts its own driver
  // the way T3 Code does there.
  const socket = windows && flags.socket === undefined ? undefined : await findDriverSocket();
  const serve = t3Command([
    "serve",
    "--base-dir",
    baseDir,
    "--host",
    "127.0.0.1",
    "--port",
    flags.port!,
    "--no-browser",
  ]);
  const server: NodeChildProcess.ChildProcess = NodeChildProcess.spawn(serve.file, serve.args, {
    env: socket === undefined ? process.env : { ...process.env, T3CODE_CUA_DRIVER_SOCKET: socket },
    stdio: ["ignore", "ignore", "pipe"],
  });
  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${flags.port}/`);
      if (res.ok) break;
    } catch {
      // Not listening yet.
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  NodeFS.mkdirSync(agentCwd, { recursive: true });
  const add = t3Command(["project", "add", "--base-dir", baseDir, agentCwd]);
  await exec(add.file, add.args).catch(() => undefined);
  return server;
};

const cli = async (baseDir: string, args: ReadonlyArray<string>) => {
  const command = t3Command(["thread", ...args, "--base-dir", baseDir, "--json"]);
  const { stdout } = await exec(command.file, command.args, { maxBuffer: 64 * 1024 * 1024 });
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
      // Claude names T3's tools mcp__t3-code__<tool>, Codex t3-code.<tool>.
      const name = (payload.toolName ?? (isShell ? "shell" : "other")).replace(
        /^(mcp__t3-code__|t3-code\.)/,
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
    agentCwd.replace(/[^A-Za-z0-9]/g, "-"),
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

/** Codex's rollout for the run: one `token_count` event per model call. */
const codexUsage = (startedAt: number) => {
  const root = NodePath.join(
    process.env.CODEX_HOME ?? NodePath.join(NodeOS.homedir(), ".codex"),
    "sessions",
  );
  if (!NodeFS.existsSync(root)) return undefined;
  const file = (NodeFS.readdirSync(root, { recursive: true }) as Array<string>)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => NodePath.join(root, name))
    .filter((path) => NodeFS.statSync(path).mtimeMs >= startedAt)
    .filter((path) => NodeFS.readFileSync(path, "utf8").includes(agentCwd))
    .sort((a, b) => NodeFS.statSync(b).mtimeMs - NodeFS.statSync(a).mtimeMs)[0];
  if (file === undefined) return undefined;
  const totals = { modelCalls: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
  for (const line of NodeFS.readFileSync(file, "utf8").split("\n")) {
    if (!line.includes('"token_count"')) continue;
    const last = (
      JSON.parse(line) as {
        payload?: { info?: { last_token_usage?: Record<string, number> } | null };
      }
    ).payload?.info?.last_token_usage;
    if (last === undefined) continue;
    totals.modelCalls += 1;
    totals.input += (last.input_tokens ?? 0) - (last.cached_input_tokens ?? 0);
    totals.cacheRead += last.cached_input_tokens ?? 0;
    totals.cacheWrite += last.cache_write_input_tokens ?? 0;
    totals.output += last.output_tokens ?? 0;
  }
  return totals;
};

const runT3 = async (task: Task, baseDir: string) => {
  const prompt = PROMPT_PREFIX + task.prompt.replaceAll("$BENCH_DIR", benchDir);
  const startedAt = Date.now();
  const stopWatch = watchFrontmost();
  let result: Record<string, unknown> = {};
  let error: string | undefined;
  let askedUser = false;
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
      agentCwd,
      prompt,
    ]);
  } catch (cause) {
    error = String((cause as { stderr?: string }).stderr ?? cause).slice(0, 2000);
    const parsed = /"threadId":"([^"]+)"/.exec(String((cause as { stdout?: string }).stdout ?? ""));
    if (parsed !== null) result = { threadId: parsed[1] };
    askedUser = (cause as { code?: unknown }).code === 2;
  }
  const elapsedMs = Date.now() - startedAt;
  // A thread waiting on a question keeps the computer control lease and would lock out every
  // later sample, so answer it and let the turn end.
  if (askedUser && typeof result.threadId === "string") {
    await cli(baseDir, [
      "send",
      result.threadId,
      "Stop here. Don't do anything else.",
      "--wait",
    ]).catch(() => undefined);
  }
  const frontmost = await stopWatch();
  const threadId = typeof result.threadId === "string" ? result.threadId : undefined;
  const text = JSON.stringify(result.text ?? result.reply ?? result.message ?? "");
  return {
    elapsedMs,
    frontmost,
    threadId,
    error,
    askedUser,
    finalText: text.slice(0, 2000),
    ...(threadId === undefined
      ? { toolCalls: {}, shellCommands: [] as Array<string> }
      : (({ counts, shellCommands }) => ({ toolCalls: counts, shellCommands }))(
          toolCalls(baseDir, threadId),
        )),
    usage:
      flags.provider === "claudeAgent"
        ? claudeUsage(startedAt)
        : flags.provider === "codex"
          ? codexUsage(startedAt)
          : undefined,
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
      // Empty it rather than delete it: Windows refuses to delete the agent process's working folder.
      NodeFS.mkdirSync(agentCwd, { recursive: true });
      for (const entry of NodeFS.readdirSync(agentCwd)) {
        try {
          NodeFS.rmSync(NodePath.join(agentCwd, entry), { recursive: true, force: true });
        } catch (cause) {
          // An app the last sample left open can hold a file; the next setup reports it.
          console.warn(`Could not remove ${entry}: ${String(cause)}`);
        }
      }
      const cd = windows ? "Set-Location $env:BENCH_DIR" : 'cd "$BENCH_DIR"';
      const setup = await sh(
        windows
          ? // The user's own window starts in front, as Finder does on macOS.
            `$null = (New-Object -ComObject WScript.Shell).AppActivate("User's terminal")\n$null = New-Item -ItemType Directory -Force $env:BENCH_DIR\nGet-ChildItem -Force $env:BENCH_DIR | Remove-Item -Recurse -Force\n${cd}\n${task.setup}`
          : `${
              linux
                ? "xdotool search --class XTerm | head -1 | xargs -r xdotool windowactivate\n"
                : ""
            }rm -rf "$BENCH_DIR" && mkdir -p "$BENCH_DIR" && ${cd}\n${task.setup}`,
      );
      const run = flags.arm === "t3" ? await runT3(task, baseDir) : await runManual(task);
      const check = await sh(`${cd}\n${task.check}`);
      const answered =
        task.answer === undefined ||
        String(run.finalText)
          .replace(/[^0-9]/g, "")
          .includes(task.answer);
      await sh(`${cd}\n${task.cleanup}`);
      // Reading a file back is fine; a command that could have done the task itself is not.
      const shellUsed =
        "shellCommands" in run
          ? (run.shellCommands as Array<string>).filter((command) => SHELL_DOES_WORK.test(command))
              .length
          : 0;
      // An answer the model worked out alone is not computer use.
      const usedApp =
        flags.arm !== "t3" ||
        ((("toolCalls" in run ? run.toolCalls : {}) as Record<string, number>).computer_act ?? 0) >
          0;
      const row = {
        id: task.id,
        app: task.app,
        kind: task.kind,
        arm: flags.arm,
        model: flags.arm === "t3" ? flags.model : undefined,
        sample,
        pass: setup.ok && check.ok && answered && shellUsed === 0 && usedApp,
        checkPassed: check.ok,
        answered,
        setupError: setup.ok ? undefined : setup.output,
        shellUsed,
        // `app` can list several names: Windows 11 and Windows Server name the same app differently.
        focusSteals: run.frontmost.filter((entry) => task.app.split("|").includes(entry.app))
          .length,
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
  for (const forward of forwards) forward.kill();
}

const fmt = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const lines = [
  `# Computer use bench: ${flags.arm}${flags.arm === "t3" ? ` (${flags.model})` : ""}, ${linux ? "Linux" : windows ? "Windows" : "macOS"}${vm === undefined ? "" : ", in a VM"}`,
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
