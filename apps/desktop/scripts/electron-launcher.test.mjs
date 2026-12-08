import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";

import { assert, it } from "vite-plus/test";

// Supply inert imports so the real startup runs without launching Electron or signalling processes.
async function runDevElectronStartup({
  desktopDir = "/repo/apps/desktop",
  spawnSync,
  spawn,
  ...context
}) {
  const source = NodeFS.readFileSync(new URL("./dev-electron.mjs", import.meta.url), "utf8");
  await NodeVM.runInNewContext(
    `(async () => { ${source.replace(/^import\s[\s\S]*?;\n/gm, "")} })()`,
    {
      NodeChildProcess: {
        execFileSync: () => undefined,
        spawnSync: spawnSync ?? (() => undefined),
        spawn: spawn ?? (() => new NodeEvents.EventEmitter()),
      },
      NodeFS: { watch: () => ({ close: () => undefined }) },
      NodeOS: { platform: () => "linux" },
      NodePath,
      desktopDir,
      resolveDevProtocolClient: () => null,
      resolveElectronLaunchCommand: (args) => ({ electronPath: "electron", args }),
      waitForResources: async () => undefined,
      URL,
      console: { error: () => undefined },
      ...makeFakeClock(),
      process: {
        env: { VITE_DEV_SERVER_URL: "http://localhost:1234" },
        execPath: "node",
        ppid: 1,
        once: () => undefined,
      },
      ...context,
    },
  );
}

async function startupCleanupPattern(desktopDir) {
  let pattern;
  await runDevElectronStartup({
    desktopDir,
    spawnSync: (command, args) => {
      if ((command === "pkill" || command === "pgrep") && args.includes("-f"))
        pattern = args.at(-1);
    },
  });
  assert.isString(pattern);
  return pattern;
}

function makeFakeClock() {
  let now = 0;
  let timers = [];
  const schedule = (callback, delay, repeat) => {
    const timer = { callback, due: now + (delay ?? 0), repeat: repeat ? (delay ?? 0) : null };
    timer.handle = { unref: () => timer.handle, ref: () => timer.handle };
    timers.push(timer);
    return timer.handle;
  };
  const clear = (handle) => {
    timers = timers.filter((timer) => timer.handle !== handle);
  };
  const flushMicrotasks = async () => {
    for (let index = 0; index < 50; index += 1) await Promise.resolve();
  };
  return {
    setTimeout: (callback, delay) => schedule(callback, delay, false),
    setInterval: (callback, delay) => schedule(callback, delay, true),
    clearTimeout: clear,
    clearInterval: clear,
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        await flushMicrotasks();
        const next = timers
          .filter((timer) => timer.due <= end)
          .toSorted((a, b) => a.due - b.due)[0];
        if (!next) break;
        now = next.due;
        if (next.repeat === null) clear(next.handle);
        else next.due = now + Math.max(next.repeat, 1);
        next.callback();
      }
      now = end;
      await flushMicrotasks();
    },
  };
}

it
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Native pgrep is unavailable on Windows.
  .skipIf(NodeOS.platform() === "win32")
  .each([
    "/tmp/t3-feature.one/apps/desktop",
    "/tmp/t3-feature.one [two](three)+?^${four}|back\\slash*/apps/desktop",
  ])("dev cleanup matches only the literal root argument: %s", async (desktopDir) => {
  const pattern = await startupCleanupPattern(desktopDir);
  const flag = `--t3code-dev-root=${desktopDir}`;
  const argvCases = [
    [flag],
    [flag, "main.cjs"],
    [flag.replace(".one", "Xone")],
    [`${flag}-two`],
    [`prefix${flag}`],
    [`--t3code-dev-root=/other${desktopDir}`],
  ];
  const children = [];
  try {
    for (const args of argvCases) {
      const child = NodeChildProcess.spawn(
        process.execPath,
        ["-e", "process.send('ready'); setInterval(() => {}, 1000)", "--", ...args],
        { stdio: ["ignore", "ignore", "inherit", "ipc"] },
      );
      children.push(child);
      await Promise.race([
        NodeEvents.once(child, "message"),
        NodeEvents.once(child, "exit").then(() => {
          throw new Error("Fixture exited before readiness");
        }),
      ]);
    }
    // Use the native ERE engine, but never execute the launcher's signal-producing command.
    const result = NodeChildProcess.spawnSync(
      "pgrep",
      ["-P", String(process.pid), "-f", "--", pattern],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    const matches = result.stdout.trim().split(/\s+/).map(Number);
    assert.sameMembers(
      matches,
      children.slice(0, 2).map((child) => child.pid),
    );
  } finally {
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = NodeEvents.once(child, "exit");
        child.kill("SIGTERM");
        await exited;
      }),
    );
  }
});

// A stand-in for the process tree: `orphans` answer pgrep for the dev root until killed.
function makeProcessTable({ orphans, killableBy }) {
  const signals = [];
  const spawnSync = (command, args) => {
    if (command === "pgrep" && args.includes("-f")) {
      return { stdout: orphans.map((pid) => `${pid}\n`).join("") };
    }
    if (command === "pkill" && args.includes("-f")) {
      signals.push(args[0]);
      if (args[0] === killableBy) orphans.length = 0;
    }
    return undefined;
  };
  return { signals, spawnSync };
}

function makeFakeApps(clock, { exitAfterMs, exitCode = 1 } = {}) {
  const launches = [];
  const spawn = (_command, args) => {
    const app = new NodeEvents.EventEmitter();
    Object.assign(app, { pid: 1000 + launches.length, exitCode: null, signalCode: null });
    app.kill = (signal) => {
      if (app.exitCode !== null || app.signalCode !== null) return;
      app.signalCode = signal;
      app.emit("exit", null, signal);
    };
    launches.push(args);
    if (exitAfterMs !== undefined) {
      clock.setTimeout(() => {
        app.exitCode = exitCode;
        app.emit("exit", exitCode, null);
      }, exitAfterMs);
    }
    return app;
  };
  return { launches, spawn };
}

it("stops an orphaned app that ignores SIGTERM before launching, and tags the launch", async () => {
  const clock = makeFakeClock();
  const table = makeProcessTable({ orphans: [4242], killableBy: "-KILL" });
  const apps = makeFakeApps(clock);
  const startup = runDevElectronStartup({ ...clock, ...table, spawn: apps.spawn });
  await clock.advance(10_000);
  await startup;

  assert.deepEqual(table.signals, ["-TERM", "-KILL"]);
  assert.equal(apps.launches.length, 1);
  assert.include(apps.launches[0], "--t3code-dev-supervised");
});

it("gives up after a few quick exits while another copy holds the lock, until the next rebuild", async () => {
  const clock = makeFakeClock();
  const logs = [];
  const watchCallbacks = [];
  const table = makeProcessTable({ orphans: [4242], killableBy: "none" });
  const apps = makeFakeApps(clock, { exitAfterMs: 300 });
  const startup = runDevElectronStartup({
    ...clock,
    ...table,
    spawn: apps.spawn,
    console: { error: (message) => logs.push(message) },
    NodeFS: {
      watch: (_directory, _options, callback) => {
        watchCallbacks.push(callback);
        return { close: () => undefined };
      },
    },
  });
  await clock.advance(10 * 60_000);
  await startup;

  assert.equal(apps.launches.length, 3);
  assert.match(logs.at(-1), /3 times .*pid 4242 .*holds the single-instance lock.*Not relaunching/);

  watchCallbacks[0]("change", "main.cjs");
  await clock.advance(10 * 60_000);
  assert.equal(apps.launches.length, 6);
});

it
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Native pgrep is unavailable on Windows.
  .skipIf(NodeOS.platform() === "win32")(
  "startup kills a real process for the dev root that ignores SIGTERM",
  async () => {
    const desktopDir = NodePath.join(
      NodeOS.tmpdir(),
      `t3-dev-orphan-${process.pid}`,
      "apps/desktop",
    );
    const orphan = NodeChildProcess.spawn(
      process.execPath,
      [
        "-e",
        "process.on('SIGTERM', () => {}); process.send('ready'); setInterval(() => {}, 1000)",
        "--",
        `--t3code-dev-root=${desktopDir}`,
      ],
      { stdio: ["ignore", "ignore", "inherit", "ipc"] },
    );
    try {
      await NodeEvents.once(orphan, "message");
      const launches = [];
      await runDevElectronStartup({
        desktopDir,
        spawnSync: NodeChildProcess.spawnSync,
        spawn: (_command, args) => {
          launches.push(args);
          return Object.assign(new NodeEvents.EventEmitter(), { exitCode: null, signalCode: null });
        },
        setTimeout,
        clearTimeout,
        setInterval: () => ({ unref: () => undefined }),
      });

      // Startup only returns once pgrep no longer sees it; the exit event follows on the next turns.
      const [, signal] = await NodeEvents.once(orphan, "exit");
      assert.equal(signal, "SIGKILL");
      assert.equal(launches.length, 1);
    } finally {
      if (orphan.exitCode === null && orphan.signalCode === null) orphan.kill("SIGKILL");
    }
  },
);
