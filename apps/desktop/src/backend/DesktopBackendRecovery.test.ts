// oxlint-disable effecttsgo/node-builtin-import -- Drive actual subprocesses and their file permissions.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import { assert, describe, expect, it } from "@effect/vitest";

import { make, matchesBackendExecutable } from "./DesktopBackendRecovery.ts";
import { recoveryDirectory } from "./DesktopBackendRecoveryDirectory.ts";
import { linuxProcessIdentity } from "./LinuxProcessIdentity.ts";
import { loadMacProcessAuditToken } from "./MacProcessAuditToken.ts";

const loadNative = () =>
  NodeProcess.platform === "darwin"
    ? loadMacProcessAuditToken()
    : Promise.resolve(linuxProcessIdentity);

const childCode = `
  import { createServer } from "node:net";
  process.send("up");
  process.once("message", () => {
    const listener = createServer();
    listener.listen(0, "127.0.0.1", () => process.send(listener.address().port));
    setTimeout(() => listener.close(), 30_000).unref();
  });
`;

const launcherCode = `
  import { spawn } from "node:child_process";
  import { once } from "node:events";
  import { unlink } from "node:fs/promises";
  const [moduleUrl, appDataDirectory, stateDir, childCode] = process.argv.slice(1);
  const { make } = await import(moduleUrl);
  const recovery = make({
    appDataDirectory,
    stateDir,
    launcherPid: process.pid,
    onRecovery: () => {},
    onError: (operation, error) => { throw new Error(operation, { cause: error }); },
  });
  const backend = spawn(process.execPath, ["--input-type=module", "-e", childCode], {
    stdio: ["ignore", "ignore", "inherit", "ipc"],
    detached: true,
  });
  // Vite+ file tracking runs children through its loader, which shows as the
  // executable for a moment after "spawn"; the backend's first message comes from node.
  await once(backend, "message");
  const record = await recovery.track(backend.pid);
  if (!record) throw new Error("Backend fixture was not recorded");
  const listening = once(backend, "message");
  backend.send("start");
  const [port] = await listening;
  process.send({ pid: backend.pid, port });
  await once(backend, "exit");
  await unlink(record);
`;

async function spawnTrackedBackend(
  appDataDirectory: string,
  stateDir: string,
  cleanup: AsyncDisposableStack,
  options: { readonly execPath?: string; readonly env?: NodeJS.ProcessEnv } = {},
) {
  const moduleUrl = new URL("./DesktopBackendRecovery.ts", import.meta.url).href;
  const launcher = NodeChildProcess.spawn(
    options.execPath ?? NodeProcess.execPath,
    ["--input-type=module", "-e", launcherCode, moduleUrl, appDataDirectory, stateDir, childCode],
    { stdio: ["ignore", "ignore", "inherit", "ipc"], env: options.env ?? NodeProcess.env },
  );
  const exited = NodeEvents.EventEmitter.once(launcher, "exit");
  const stopLauncher = async () => {
    launcher.kill("SIGKILL");
    await exited;
  };
  cleanup.defer(stopLauncher);
  const backend = await Promise.race([
    NodeEvents.EventEmitter.once(launcher, "message").then(
      ([message]) => message as { pid: number; port: number },
    ),
    exited.then(() => {
      throw new Error("Fixture launcher exited before its backend was ready");
    }),
  ]);
  const native = await loadNative();
  const token = native.read(backend.pid);
  assert.isDefined(token);
  cleanup.defer(() => native.signal(token, "SIGKILL"));
  return { ...backend, token, stopLauncher };
}

// Vite+ file tracking starts processes through a loader, then restores /proc/<pid>/exe with
// prctl(PR_SET_MM). Where the kernel refuses that call, the link names the loader for good.
// The tracker answers a process's reads of its own link, so a child has to read it.
function fileTrackingHidesExecutable() {
  if (NodeProcess.platform !== "linux") return false;
  const link = NodeChildProcess.execFileSync("readlink", [`/proc/${NodeProcess.pid}/exe`], {
    encoding: "utf8",
  }).trim();
  return NodePath.basename(link).startsWith("fspy_preload_");
}

async function checkPortIsFree(port: number) {
  const listener = NodeNet.createServer();
  listener.listen(port, "127.0.0.1");
  try {
    await NodeEvents.EventEmitter.once(listener, "listening");
  } finally {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
}

describe.runIf(NodeProcess.platform === "darwin" || NodeProcess.platform === "linux")(
  "desktop backend recovery",
  () => {
    it("accepts only the desktop's own packaged helper as an alternate backend executable", () => {
      const contents = "/Applications/Renamed.app/Contents";
      const desktop = `${contents}/MacOS/T3 Code (Nightly)`;
      const helper = `${contents}/Frameworks/T3 Code (Nightly) Helper.app/Contents/MacOS/T3 Code (Nightly) Helper`;
      assert.isTrue(matchesBackendExecutable(desktop, helper, "darwin"));
      assert.isFalse(
        matchesBackendExecutable(desktop, helper.replace("Renamed", "Other"), "darwin"),
      );
      assert.isFalse(matchesBackendExecutable(desktop, helper, "linux"));
      assert.isFalse(matchesBackendExecutable("/usr/bin/node", undefined, "darwin"));
    });

    it("skips the recovery worker only for a missing or empty owner-only directory", async () => {
      await using appData = await NodeFSP.mkdtempDisposable(
        NodePath.join(NodeOS.tmpdir(), "t3-backend-records-"),
      );
      const records = recoveryDirectory(appData.path);
      assert.isTrue(await records.hasNoPendingRecords());
      await NodeFSP.mkdir(records.path, { mode: 0o700 });
      assert.isTrue(await records.hasNoPendingRecords());
      await NodeFSP.chmod(records.path, 0o755);
      assert.isFalse(await records.hasNoPendingRecords());
      await NodeFSP.chmod(records.path, 0o700);
      await NodeFSP.writeFile(NodePath.join(records.path, "pending.partial"), "");
      assert.isFalse(await records.hasNoPendingRecords());
    });

    it("releases a frozen orphan's port and leaves a backend with a live launcher running", async (ctx) => {
      if (fileTrackingHidesExecutable()) {
        return ctx.skip(
          "Vite+ file tracking hides process executables on this kernel. Run `vp test run` in apps/desktop instead.",
        );
      }
      await using cleanup = new AsyncDisposableStack();
      const appDataDirectory = await NodeFSP.mkdtemp(
        NodePath.join(NodeOS.tmpdir(), "t3-backend-recovery-"),
      );
      cleanup.defer(() => NodeFSP.rm(appDataDirectory, { recursive: true, force: true }));
      // The first launcher records ownership before the home exists.
      const stateDir = NodePath.join(appDataDirectory, "home", "userdata");
      const orphan = await spawnTrackedBackend(appDataDirectory, stateDir, cleanup);
      await NodeFSP.mkdir(stateDir, { recursive: true });
      const live = await spawnTrackedBackend(appDataDirectory, stateDir, cleanup);
      const native = await loadNative();
      const recovered: number[] = [];
      const errors: unknown[] = [];
      const recovery = make({
        appDataDirectory,
        stateDir,
        launcherPid: NodeProcess.pid,
        onRecovery: (pid) => recovered.push(pid),
        onError: (_, error) => errors.push(error),
      });

      NodeProcess.kill(orphan.pid, "SIGSTOP");
      await orphan.stopLauncher();
      await expect(checkPortIsFree(orphan.port)).rejects.toMatchObject({ code: "EADDRINUSE" });

      const wrongVersion = Buffer.from(live.token, "hex");
      wrongVersion[28] = wrongVersion[28]! ^ 1;
      native.signal(wrongVersion.toString("hex"), "SIGKILL");
      assert.equal(native.read(live.pid), live.token);

      const otherHome = make({
        appDataDirectory,
        stateDir: NodePath.join(stateDir, "other"),
        launcherPid: NodeProcess.pid,
        onRecovery: (pid) => recovered.push(pid),
        onError: (_, error) => errors.push(error),
      });
      await otherHome.recover();
      assert.deepEqual(recovered, []);

      const records = NodePath.join(appDataDirectory, "t3code-backend-recovery");
      for (const name of await NodeFSP.readdir(records))
        await NodeFSP.chmod(NodePath.join(records, name), 0o644);
      await recovery.recover();
      assert.deepEqual(recovered, []);
      assert.equal(native.read(orphan.pid), orphan.token);
      for (const name of await NodeFSP.readdir(records))
        await NodeFSP.chmod(NodePath.join(records, name), 0o600);

      await recovery.recover();
      assert.deepEqual(errors, []);
      assert.deepEqual(recovered, [orphan.pid]);
      assert.isUndefined(native.read(orphan.pid));
      await checkPortIsFree(orphan.port);
      assert.equal(native.read(live.pid), live.token);
    });
  },
);
