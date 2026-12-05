// @effect-diagnostics nodeBuiltinImport:off - Runs the rendered launcher in a real shell.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { type CliShimTarget, renderCliShim } from "./DesktopCliShim.ts";

const directories: Array<string> = [];
afterEach(() => {
  for (const directory of directories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

const tempRoot = () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cli-shim-"));
  directories.push(root);
  return root;
};

const writeExecutable = (path: string, content: string) => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, content, { mode: 0o755 });
};

const writeShim = (root: string, target: CliShimTarget) => {
  const shim = NodePath.join(root, "bin", "t3");
  writeExecutable(shim, renderCliShim({ target, shimPath: shim, t3Home: `${root}/home` }));
  return shim;
};

const run = (shim: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = {}) =>
  NodeChildProcess.spawnSync(shim, args, {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...env },
  });

const REPORTER =
  '#!/bin/sh\necho "node=$ELECTRON_RUN_AS_NODE cli=$T3CODE_CLI_PATH home=$T3CODE_HOME appimage=$APPIMAGE"\nprintf "%s\\n" "$@"\nexit 3\n';

const fakeAppImage = (canMount = true, app = REPORTER) => {
  const root = tempRoot();
  const image = NodePath.join(root, "image");
  writeExecutable(NodePath.join(image, "t3code"), app);
  const appImage = NodePath.join(root, "T3 Code.AppImage");
  writeExecutable(
    appImage,
    [
      "#!/bin/sh",
      `if [ "$1" = --appimage-extract ]; then cp -R '${image}' squashfs-root; exit 0; fi`,
      '[ "$1" = --appimage-mount ] || exit 9',
      '[ -n "$APPIMAGE_EXTRACT_AND_RUN" ] && exit 8',
      `echo $$ >'${root}/mounter.pid'`,
      canMount ? `echo '${image}'` : 'echo "Cannot mount AppImage"; exit 1',
      // Like the FUSE runtime, any of these unmounts. fd 3 reports to the test when it is open.
      "trap 'echo unmounted >&3 2>/dev/null; exit 0' TERM HUP INT",
      "trap 'echo mounted >&3 2>/dev/null' WINCH",
      "while :; do sleep 0.05; done",
      "",
    ].join("\n"),
  );
  const shim = writeShim(root, { kind: "appimage", appImage, executableName: "t3code" });
  return { root, image, appImage, shim };
};

const fakeNodeAppImage = (script = 'console.log("launched"); process.exit(3);') => {
  const fixture = fakeAppImage();
  const { image } = fixture;
  const executable = NodePath.join(image, "t3code");
  NodeFS.unlinkSync(executable);
  NodeFS.symlinkSync(process.execPath, executable);
  const entry = NodePath.join(image, "resources/app.asar/apps/server/dist/bin.mjs");
  NodeFS.mkdirSync(NodePath.dirname(entry), { recursive: true });
  NodeFS.writeFileSync(entry, script);
  return fixture;
};

// Stays up after a signal until the test lets it finish, like a server shutting down.
const SLOW_SERVER = [
  "#!/bin/sh",
  "trap 'echo stopping >&3; read go; echo \"stopped $go\" >&3; exit 7' TERM HUP INT",
  "echo ready",
  "while :; do sleep 0.05; done",
  "",
].join("\n");

// Blocks the launcher at `targetLine` until the test writes to the FIFO, ignoring INT/TERM/HUP.
const insertGate = (
  shim: string,
  gateFifo: string,
  matchLine: (line: string) => boolean,
  childBoundary?: "before-reset" | "before-ready" | "after-ready" | "after-token" | "forward",
  label = "gate",
) => {
  NodeChildProcess.execFileSync("mkfifo", [gateFifo]);
  const script = NodeFS.readFileSync(shim, "utf8").split("\n");
  const index = script.flatMap((line, i) => (matchLine(line) ? [i] : []));
  expect(index).toHaveLength(1);
  const gate = `sh -c 'trap "" INT TERM HUP; if ( : </dev/tty ) 2>/dev/null; then echo tty >&3; else echo no-tty >&3; fi; echo ${label} >&3; read _ <"$1"' _ ${JSON.stringify(gateFifo)}`;
  if (childBoundary === "forward") {
    script[index[0]!] = script[index[0]!]!.replace(
      'kill -"$1" "$cli"',
      `{ ${gate}; kill -"$1" "$cli"; }`,
    );
  } else if (childBoundary === "before-reset") {
    const line = script[index[0]!]!;
    const suffix = " <&9 9<&- &";
    script[index[0]!] = `(${gate}; exec ${line.slice(0, -suffix.length)})${suffix}`;
  } else if (childBoundary !== undefined) {
    const target =
      childBoundary === "before-ready"
        ? 'kill -USR1 "$1"'
        : childBoundary === "after-ready"
          ? "shift 2"
          : '[ "$launch" = run ] || exit 130;';
    const quotedGate = gate.replaceAll("'", `'"'"'`);
    const replacement =
      childBoundary === "after-token" ? `${target} ${quotedGate};` : `${quotedGate}; ${target}`;
    expect(script[index[0]!]).toContain(target);
    script[index[0]!] = script[index[0]!]!.replace(target, replacement);
  } else {
    const seen = `test_${label.replaceAll("-", "_")}`;
    script.splice(index[0]! + 1, 0, `if [ -z "$${seen}" ]; then ${seen}=1; ${gate}; fi`);
  }
  NodeFS.writeFileSync(shim, script.join("\n"));
};

const reportCliExit = (shim: string) => {
  const statusWrite = '>"$work/status"\n';
  const script = NodeFS.readFileSync(shim, "utf8");
  expect(script).toContain(statusWrite);
  NodeFS.writeFileSync(
    shim,
    script.replace(statusWrite, `${statusWrite}  printf 'cli-exit %s\\n' "$result" >&3\n`),
  );
};

// The launcher mounts only under setsid, which stock macOS and Windows lack; there it extracts instead.
const hasSetsid = NodeChildProcess.spawnSync("setsid", ["true"]).status === 0;

const lines = (stream: NodeJS.ReadableStream) => {
  const seen: Array<string> = [];
  const waiters: Array<() => void> = [];
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buffer += chunk;
    const parts = buffer.split("\n");
    buffer = parts.pop()!;
    seen.push(...parts);
    for (const wake of waiters.splice(0)) wake();
  });
  const until = async (match: (line: string) => boolean) => {
    for (;;) {
      const line = seen.find(match);
      if (line !== undefined) return line;
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
  };
  return { seen, until };
};

describe("renderCliShim", () => {
  // Ctrl-C, an SSH hangup, or a supervisor signals the process group. systemd's default KillMode
  // also signals the mounter, and KillMode=mixed signals only the launcher.
  // A signal can also land while the server is starting, before the launcher knows its PID.
  it.skipIf(!hasSetsid).each([
    ["SIGTERM", "the process group"],
    ["SIGHUP", "the process group"],
    ["SIGINT", "the process group"],
    ["SIGTERM", "every process"],
    ["SIGTERM", "the launcher"],
    ["SIGHUP", "the launcher"],
    ["SIGINT", "the launcher"],
  ] as const)(
    "keeps the AppImage mounted until the server exits after %s to %s while it is running",
    async (signal, target) => {
      const { root, shim } = fakeAppImage(true, SLOW_SERVER);
      reportCliExit(shim);
      const child = NodeChildProcess.spawn(shim, [], {
        detached: true,
        env: { PATH: process.env.PATH },
        stdio: ["pipe", "pipe", "ignore", "pipe"],
      });
      let mounter: number | undefined;
      try {
        const stdout = lines(child.stdout!);
        const events = lines(child.stdio[3] as NodeJS.ReadableStream);
        const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
        await stdout.until((line) => line === "ready");
        mounter = Number(NodeFS.readFileSync(NodePath.join(root, "mounter.pid"), "utf8"));

        process.kill(target === "the launcher" ? child.pid! : -child.pid!, signal);
        if (target === "every process") process.kill(mounter, signal);
        const first = await events.until((line) => line === "stopping" || line === "unmounted");
        expect(first).toBe("stopping");
        // The shell runs pending traps in ascending signal number, and WINCH outnumbers TERM and
        // HUP, so a mounter that also got the group signal unmounts before it answers this probe.
        process.kill(mounter, "SIGWINCH");
        const mount = await events.until((line) => line === "mounted" || line === "unmounted");
        expect(mount).toBe("mounted");

        child.stdin!.end("go\n");
        expect(await exited).toBe(7);
        expect(events.seen.slice(-3)).toEqual(["stopped go", "cli-exit 7", "unmounted"]);
      } finally {
        for (const pid of [-child.pid!, mounter]) {
          if (pid === undefined) continue;
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
      }
    },
  );

  it.skipIf(!hasSetsid).each(["SIGINT", "SIGTERM"] as const)(
    "keeps the AppImage mounted through real service shutdown after duplicated %s",
    async (signal) => {
      const { root, image, shim } = fakeNodeAppImage();
      const outDir = NodePath.join(root, "bundle");
      const input = NodeURL.fileURLToPath(
        new URL("../../../server/src/cli/serviceLauncher.ts", import.meta.url),
      );
      const { build } = await import("vite-plus");
      await build({
        configFile: false,
        logLevel: "silent",
        root: NodePath.dirname(input),
        ssr: { noExternal: true },
        build: {
          ssr: true,
          outDir,
          rollupOptions: {
            input,
            output: { format: "es", entryFileNames: "service-launcher.mjs" },
          },
        },
      });
      const home = NodePath.join(root, "home");
      const version = NodePath.join(home, "runtime/versions/1.0.0");
      const servicePid = NodePath.join(root, "service.pid");
      const completed = NodePath.join(root, "completed");
      writeExecutable(
        NodePath.join(version, "t3"),
        `#!${process.execPath}
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(servicePid)}, String(process.pid));
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  console.log("stopping");
  process.stdin.once("data", () => {
    fs.writeFileSync(${JSON.stringify(completed)}, "complete");
    console.log("service-complete");
    process.exit(0);
  });
  process.stdin.resume();
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
process.stdin.resume();
console.log("ready");
`,
      );
      NodeFS.writeFileSync(NodePath.join(version, ".install-complete"), "1.0.0\n");
      NodeFS.writeFileSync(
        NodePath.join(home, "runtime/service-state.json"),
        JSON.stringify({ protocol: 4, activeVersion: "1.0.0" }),
      );
      const moduleUrl = NodeURL.pathToFileURL(NodePath.join(outDir, "service-launcher.mjs")).href;
      // A signal listener used for observation would hide the once-handler regression.
      NodeFS.writeFileSync(
        NodePath.join(image, "resources/app.asar/apps/server/dist/bin.mjs"),
        `import { runServiceLauncherCli } from ${JSON.stringify(moduleUrl)};
const emit = process.emit;
let signals = 0;
process.emit = function (event, ...args) {
  const result = Reflect.apply(emit, this, [event, ...args]);
  if (event === ${JSON.stringify(signal)}) console.log("launcher-signal-" + ++signals);
  return result;
};
await runServiceLauncherCli();
`,
      );
      const forward = NodePath.join(root, "forward");
      insertGate(shim, forward, (line) => line.includes('kill -"$1" "$cli"'), "forward");
      const child = NodeChildProcess.spawn(shim, [], {
        detached: true,
        env: { PATH: process.env.PATH },
        stdio: ["pipe", "pipe", "ignore", "pipe"],
      });
      let mounter: number | undefined;
      let service: number | undefined;
      try {
        const stdout = lines(child.stdout!);
        const events = lines(child.stdio[3] as NodeJS.ReadableStream);
        const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
        await stdout.until((line) => line === "ready");
        service = Number(NodeFS.readFileSync(servicePid, "utf8"));
        mounter = Number(NodeFS.readFileSync(NodePath.join(root, "mounter.pid"), "utf8"));
        const secondSignal = Promise.race([
          stdout.until((line) => line === "launcher-signal-2"),
          events.until((line) => line === "unmounted"),
        ]);
        process.kill(-child.pid!, signal);
        await stdout.until((line) => line === "stopping");
        await events.until((line) => line === "gate");
        await stdout.until((line) => line === "launcher-signal-1");
        NodeFS.writeFileSync(forward, "go\n");
        const outcome = await secondSignal;
        let mount: string | undefined;
        if (outcome === "launcher-signal-2") {
          process.kill(mounter, "SIGWINCH");
          mount = await events.until((line) => line === "mounted" || line === "unmounted");
        }
        const finishedBeforeRelease = NodeFS.existsSync(completed);
        child.stdin!.end("go\n");
        const status = await exited;
        expect(outcome).toBe("launcher-signal-2");
        expect(mount).toBe("mounted");
        expect(finishedBeforeRelease).toBe(false);
        expect(status).toBe(0);
        expect(stdout.seen.at(-1)).toBe("service-complete");
        expect(events.seen.at(-1)).toBe("unmounted");
      } finally {
        for (const pid of [-child.pid!, mounter, service]) {
          if (pid === undefined) continue;
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
      }
    },
  );

  it.skipIf(!hasSetsid).each([
    ["SIGTERM", "before-check", "the launcher"],
    ["SIGHUP", "before-check", "the launcher"],
    ["SIGINT", "before-check", "the process group"],
    ["SIGINT", "after-check", "the process group"],
    ["SIGTERM", "after-check", "the launcher"],
    ["SIGHUP", "after-check", "the launcher"],
    ["SIGINT", "before-pid", "the process group"],
    ["SIGTERM", "before-pid", "the process group"],
    ["SIGHUP", "before-pid", "the process group"],
    ["SIGINT", "after-token", "the process group"],
    ["SIGINT", "after-token", "the launcher"],
    ["SIGTERM", "after-token", "the launcher"],
    ["SIGHUP", "after-token", "the launcher"],
    ["SIGINT", "before-reset", "the process group"],
    ["SIGINT", "before-ready", "the process group"],
    ["SIGINT", "after-ready", "the process group"],
  ] as const)(
    "exits 130 and unmounts without launching the server if %s lands %s on %s",
    async (signal, phase, target) => {
      const { root, shim } = fakeNodeAppImage();
      const gateFifo = NodePath.join(root, "gate");
      const holdForward = phase === "after-token" && target === "the launcher";
      const forward = NodePath.join(root, "forward");
      insertGate(
        shim,
        gateFifo,
        (line) =>
          phase === "before-check"
            ? line === "trap 'on_signal INT' INT"
            : phase === "after-check"
              ? line === '[ -z "$pending" ] || exit 130'
              : phase === "before-pid"
                ? line.startsWith("supervise ")
                : line.trimStart().startsWith("env --default-signal=INT,TERM,HUP sh -c"),
        phase === "after-token" ||
          phase === "before-reset" ||
          phase === "before-ready" ||
          phase === "after-ready"
          ? phase
          : undefined,
      );
      if (holdForward) {
        insertGate(
          shim,
          forward,
          (line) => line.includes('kill -"$1" "$cli"'),
          "forward",
          "forward",
        );
        reportCliExit(shim);
      }
      const child = NodeChildProcess.spawn(shim, [], {
        detached: true,
        env: { PATH: process.env.PATH },
        stdio: ["pipe", "pipe", "ignore", "pipe"],
      });
      let mounter: number | undefined;
      try {
        const stdout = lines(child.stdout!);
        const events = lines(child.stdio[3] as NodeJS.ReadableStream);
        const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
        await events.until((line) => line === "gate");
        mounter = Number(NodeFS.readFileSync(NodePath.join(root, "mounter.pid"), "utf8"));

        process.kill(target === "the launcher" ? child.pid! : -child.pid!, signal);
        if (holdForward) await events.until((line) => line === "forward");
        NodeFS.writeFileSync(gateFifo, "go\n");
        if (holdForward) {
          // The child must finish while the parent's signal forwarding is still blocked.
          await events.until((line) => line.startsWith("cli-exit ") || line === "unmounted");
          NodeFS.writeFileSync(forward, "go\n");
        }
        expect({ status: await exited, stdout: stdout.seen, events: events.seen }).toEqual({
          status: 130,
          stdout: [],
          events: holdForward
            ? ["no-tty", "gate", "no-tty", "forward", "cli-exit 130", "unmounted"]
            : ["no-tty", "gate", "unmounted"],
        });
      } finally {
        for (const pid of [-child.pid!, mounter]) {
          if (pid === undefined) continue;
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
      }
    },
  );

  it
    .skipIf(!hasSetsid)
    .each([
      [200, "control"],
      [200, "waiting-int"],
      [200, "waiting-group-int"],
      [200, "waiting-group-term"],
      [200, "waiting-group-hup"],
      ...[0, 42, 127, 130, 137, 143, 200].flatMap((status) =>
        ["collected-term", "collected-hup", "waiting-term", "waiting-hup"].map(
          (phase) => [status, phase] as const,
        ),
      ),
    ] as const)("preserves exit %s during %s", async (status, phase) => {
    const waiting = phase.startsWith("waiting");
    const { root, shim } = fakeNodeAppImage(
      waiting
        ? `process.on("SIGTERM", () => console.log("stopping")); process.on("SIGHUP", () => console.log("stopping")); process.on("SIGINT", () => console.log("stopping")); console.log("ready"); process.stdin.once("data", () => process.exit(${status})); process.stdin.resume();`
        : `process.exit(${status});`,
    );
    const beforeWait = NodePath.join(root, "before-wait");
    const collected = NodePath.join(root, "collected");
    if (phase.startsWith("collected")) {
      NodeFS.writeFileSync(
        shim,
        NodeFS.readFileSync(shim, "utf8").replace(
          'kill -USR1 "$1"',
          'kill -USR1 "$1"; echo reset-ready >&3',
        ),
      );
      insertGate(shim, beforeWait, (line) => line === "release", undefined, "before-wait");
      insertGate(
        shim,
        collected,
        (line) => line.trim().startsWith('wait "$cli"') || line.trim().startsWith('wait "$worker"'),
        undefined,
        "collected",
      );
    }
    const child = NodeChildProcess.spawn(shim, [], {
      detached: true,
      env: { PATH: process.env.PATH },
      stdio: ["pipe", "pipe", "ignore", "pipe"],
    });
    let mounter: number | undefined;
    try {
      const stdout = lines(child.stdout!);
      const events = lines(child.stdio[3] as NodeJS.ReadableStream);
      const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
      if (phase.startsWith("collected")) {
        await events.until((line) => line === "reset-ready");
        await events.until((line) => line === "before-wait");
        NodeFS.writeFileSync(beforeWait, "go\n");
        await events.until((line) => line === "collected");
      } else if (waiting) {
        await stdout.until((line) => line === "ready");
      }
      if (phase !== "control") {
        mounter = Number(NodeFS.readFileSync(NodePath.join(root, "mounter.pid"), "utf8"));
        process.kill(
          phase.includes("-group-") ? -child.pid! : child.pid!,
          phase.endsWith("hup") ? "SIGHUP" : phase.endsWith("int") ? "SIGINT" : "SIGTERM",
        );
        if (waiting) await stdout.until((line) => line === "stopping");
        process.kill(mounter, "SIGWINCH");
        expect(await events.until((line) => line === "mounted" || line === "unmounted")).toBe(
          "mounted",
        );
        if (waiting) child.stdin!.end("go\n");
        else NodeFS.writeFileSync(collected, "go\n");
      }
      expect(await exited).toBe(status);
      mounter = Number(NodeFS.readFileSync(NodePath.join(root, "mounter.pid"), "utf8"));
      expect(events.seen.at(-1)).toBe("unmounted");
    } finally {
      for (const pid of [-child.pid!, mounter]) {
        if (pid === undefined) continue;
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
  });

  it
    .skipIf(!hasSetsid)
    .each([
      "before-ready",
      "after-ready",
      "token-eof",
      "missing-status",
      "invalid-status",
    ] as const)(
    "cleans up when child startup or exit-status collection fails %s",
    async (phase) => {
      const { root, shim } = fakeNodeAppImage("process.exit(0);");
      const script = NodeFS.readFileSync(shim, "utf8");
      NodeFS.writeFileSync(
        shim,
        phase === "before-ready"
          ? script.replace('kill -USR1 "$1"', 'exit 42; kill -USR1 "$1"')
          : phase === "after-ready"
            ? script.replace('kill -USR1 "$1"', 'kill -USR1 "$1"; exit 42')
            : phase === "token-eof"
              ? script.replace(/^release\(\).*$/m, 'release() { [ -z "$ready" ] || exec 8>&-; }')
              : phase === "missing-status"
                ? script.replace('>"$work/status"', '>"$work/discarded-status"')
                : script.replace('"$result" >"$work/status"', '"invalid" >"$work/status"'),
      );
      const child = NodeChildProcess.spawn(shim, [], {
        detached: true,
        env: { PATH: process.env.PATH },
        stdio: ["pipe", "pipe", "ignore", "pipe"],
      });
      let mounter: number | undefined;
      try {
        const stdout = lines(child.stdout!);
        const events = lines(child.stdio[3] as NodeJS.ReadableStream);
        const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
        expect(await exited).toBe(phase === "token-eof" ? 130 : phase.endsWith("status") ? 1 : 42);
        mounter = Number(NodeFS.readFileSync(NodePath.join(root, "mounter.pid"), "utf8"));
        expect(stdout.seen).toEqual([]);
        expect(events.seen).toEqual(["unmounted"]);
      } finally {
        for (const pid of [-child.pid!, mounter]) {
          if (pid === undefined) continue;
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
      }
    },
  );

  it.skipIf(!hasSetsid)("rejects GNU env without SIGINT reset support before mounting", () => {
    const { root, shim } = fakeAppImage();
    const tools = NodePath.join(root, "tools");
    writeExecutable(NodePath.join(tools, "env"), "#!/bin/sh\nexit 1\n");
    const result = run(shim, [], { PATH: `${tools}:${process.env.PATH}` });
    expect(result.status).toBe(127);
    expect(result.stderr).toContain("requires GNU env with --default-signal=INT support");
    expect(NodeFS.existsSync(NodePath.join(root, "mounter.pid"))).toBe(false);
  });

  it("extracts the AppImage where it cannot be mounted", () => {
    const { shim } = fakeAppImage(false);
    const result = run(shim, ["--version"], { APPIMAGE_EXTRACT_AND_RUN: "1" });
    expect(result.status).toBe(3);
    expect(result.stdout).toMatch(
      /squashfs-root\/resources\/app\.asar\/apps\/server\/dist\/bin\.mjs/,
    );
  });

  // The server skips its compile cache only under APPIMAGE; each mount path is new.
  it("tells the CLI it runs from the mounted AppImage", () => {
    const { appImage, shim } = fakeAppImage();
    const result = run(shim, ["--version"]);
    expect(result.status).toBe(3);
    expect(result.stdout).toContain(`appimage=${appImage}`);
    const closedStdin = NodeChildProcess.spawnSync("sh", ["-c", '"$0" --version <&-', shim]);
    expect(closedStdin.status).toBe(3);
  });

  it("keeps the install's T3 home under sudo, unless one is set", () => {
    const root = tempRoot();
    writeExecutable(NodePath.join(root, "app"), REPORTER);
    const shim = writeShim(root, {
      kind: "direct",
      executable: NodePath.join(root, "app"),
      entry: "/bin.mjs",
    });
    expect(run(shim, []).stdout).toContain(`home=${root}/home`);
    expect(run(shim, [], { T3CODE_HOME: "/elsewhere" }).stdout).toContain("home=/elsewhere");
    const relative = NodeChildProcess.spawnSync("./bin/t3", [], { cwd: root, encoding: "utf8" });
    expect(relative.stdout).toContain(`cli=${shim}`);
  });

  it("runs an installed app's server directly", () => {
    const root = tempRoot();
    const executable = NodePath.join(root, "opt", "T3 Code", "t3code");
    writeExecutable(executable, REPORTER);
    const shim = writeShim(root, {
      kind: "direct",
      executable,
      entry: "/opt/T3's/app.asar/bin.mjs",
    });
    expect(run(shim, ["browser", "setup"]).stdout.split("\n").slice(1)).toEqual([
      "/opt/T3's/app.asar/bin.mjs",
      "browser",
      "setup",
      "",
    ]);
  });

  it("writes a Windows launcher that keeps cmd from reinterpreting paths", () => {
    const executable = "C:\\Apps\\R&whoami&X 100%\\!CHANNEL!\\T3 Code.exe";
    const script = renderCliShim({
      target: { kind: "windows", executable, entry: "C:\\Apps\\server.asar\\bin.mjs" },
      shimPath: "C:\\Users\\José\\.t3\\bin\\t3.cmd",
      t3Home: "C:\\Users\\José\\.t3",
    });
    const lines = script.split("\r\n");
    expect(lines).toContain("setlocal EnableExtensions DisableDelayedExpansion");
    expect(lines).toContain("chcp 65001 >nul");
    expect(lines).toContain(
      'if exist "C:\\Apps\\R&whoami&X 100%%\\!CHANNEL!\\T3 Code.exe" goto run',
    );
    const bare = lines.filter(
      (line) => line.includes("whoami") && !/"[^"]*whoami[^"]*"/.test(line),
    );
    expect(bare).toEqual([]);
    expect(lines).toContain('set "T3CODE_CLI_PATH=C:\\Users\\José\\.t3\\bin\\t3.cmd"');
  });
});
