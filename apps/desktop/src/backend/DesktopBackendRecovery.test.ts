// @effect-diagnostics nodeBuiltinImport:off - Drive actual subprocesses and their file permissions.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import { assert, describe, expect, it } from "@effect/vitest";

import { make, recoverRecord, recoveryExecutableScopes } from "./DesktopBackendRecovery.ts";
import { linuxProcessIdentity } from "./LinuxProcessIdentity.ts";
import { loadMacProcessAuditToken } from "./MacProcessAuditToken.ts";

const loadNative = () =>
  NodeProcess.platform === "darwin"
    ? loadMacProcessAuditToken()
    : Promise.resolve(linuxProcessIdentity);

const childCode = `
  import { createServer } from "node:net";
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
  await once(backend, "spawn");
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

async function checkPortIsFree(port: number) {
  const listener = NodeNet.createServer();
  listener.listen(port, "127.0.0.1");
  try {
    await NodeEvents.EventEmitter.once(listener, "listening");
  } finally {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
}

it("recovers only the executable associated with the current or legacy macOS record", async () => {
  const home = "/state";
  const legacy = "/Applications/Y3 Code.app/Contents/MacOS/Y3 Code";
  const sidecar = "/Applications/Y3 Code.app/Contents/Resources/runtime/node";
  const scopeFor = (file: string) =>
    NodeCrypto.createHash("sha256")
      .update(JSON.stringify([home, file]))
      .digest("hex");
  const scopes = recoveryExecutableScopes(home, sidecar, legacy);

  for (const [recorded, observed, shouldSignal] of [
    [sidecar, sidecar, true],
    [legacy, legacy, true],
    [sidecar, legacy, false],
    [legacy, sidecar, false],
    [sidecar, "/usr/local/bin/node", false],
    [legacy, undefined, false],
  ] as const) {
    const token = (pid: number, version: number) => {
      const bytes = Buffer.alloc(32);
      bytes.writeUInt32LE(pid, 20);
      bytes.writeUInt32LE(version, 28);
      return bytes.toString("hex");
    };
    const launcher = token(530, 1);
    const backend = token(531, 1);
    const signaled: string[] = [];
    const scope = scopeFor(recorded);
    assert.equal(scopes.get(scope), recorded);
    const recovered = await recoverRecord(
      {
        read: (pid) => (pid === 531 && signaled.length === 0 ? backend : token(pid, 2)),
        executable: () => observed,
        parent: () => 1,
        signal: (target) => {
          signaled.push(target);
        },
      },
      { version: 1, bootId: "", scope, launcher, backend },
      {
        launcherPid: 600,
        expectedExecutable: scopes.get(scope),
        onRecovery: () => {},
        signal: new AbortController().signal,
      },
    );
    assert.equal(recovered, shouldSignal);
    assert.deepEqual(signaled, shouldSignal ? [backend] : []);
  }
});

describe.runIf(NodeProcess.platform === "darwin" || NodeProcess.platform === "linux")(
  "desktop backend recovery",
  () => {
    it("releases a frozen orphan's port and leaves a backend with a live launcher running", async () => {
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
