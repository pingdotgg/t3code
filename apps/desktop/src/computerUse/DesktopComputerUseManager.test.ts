// @effect-diagnostics nodeBuiltinImport:off -- Test peers use real private Unix sockets.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeStream from "node:stream";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import type { ComputerUseSnapshot } from "@t3tools/contracts";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { Manager } from "./DesktopComputerUseManager.ts";
import {
  HostStartupError,
  launchHost,
  loadVerifiedHostAddon,
  qualifyHost,
  startHost,
} from "./HostClient.ts";
import { connectSocket } from "./PrivateChannel.ts";
import { connectServer } from "./ServerControlClient.ts";

const bundle = "/Example.app/Contents/Helpers/Y3 Computer Use Host.app";
const executable = "/Example.app/Contents/MacOS/Y3 Code";

async function endpoint(
  path: string,
  onMessage: (message: unknown, peer: NodeNet.Socket) => void,
  onListening: () => void,
) {
  const clients = new Set<NodeNet.Socket>();
  const connected = Promise.withResolvers<NodeNet.Socket>();
  const server = NodeNet.createServer((peer) => {
    clients.add(peer);
    peer.on("error", () => undefined);
    peer.on("close", () => clients.delete(peer));
    NodeReadline.createInterface({ input: peer, crlfDelay: Infinity }).on("line", (line) => {
      onMessage(JSON.parse(line), peer);
    });
    connected.resolve(peer);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  onTestFinished(async () => {
    for (const client of clients) client.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  onListening();
  return connected.promise;
}

const send = (peer: NodeStream.Duplex, message: object) =>
  peer.write(`${JSON.stringify(message)}\n`);
const circle = {
  accessibility: true,
  screenRecording: true,
  responsibleBundleId: "test.host",
  responsiblePid: 20,
  checkedAt: "2026-01-01T00:00:00.000Z",
};

function fixture(
  persisted = false,
  capabilities = { supportsObserve: true, supportsControl: true },
  options: { failDisconnect?: boolean } = {},
) {
  const serverFrames: unknown[] = [];
  const hostFrames: unknown[] = [];
  const runtimes: string[] = [];
  const peerConnections: Promise<NodeNet.Socket>[] = [];
  const states: ComputerUseSnapshot[] = [];
  const nextState = { listener: (_: ComputerUseSnapshot) => {} };
  const pingSeen = Promise.withResolvers<void>();
  const disconnectSeen = Promise.withResolvers<void>();
  const timers = new Map<() => void, number>();
  const hasExited = vi.fn((_pid: number) => false);
  let beforeRefreshReply: (reply: () => void) => void = (reply) => reply();
  let beforeStop: () => Promise<void> = async () => {};
  let serverEnabled = false;
  let hostConnected = false;
  let supportsObserve = false;
  let supportsControl = false;
  let permissions: ComputerUseSnapshot["permissions"] = null;
  let stopPending = false;
  let generation = 0;
  const getSnapshot = (): ComputerUseSnapshot => ({
    enabled: serverEnabled,
    supported: true,
    unsupportedReason: null,
    hostConnected,
    supportsObserve,
    supportsControl,
    permissions,
    pendingRequest: null,
    activeGrant: null,
    stopPending,
    externalPairing: { activeCodeExpiresAt: null, activeConnections: [] },
  });
  const writePreference = vi.fn(async (value: boolean) => {
    persisted = value;
  });
  const waitForExit = vi.fn(async (_pid: number) => true);
  const mode = capabilities.supportsObserve ? "developer-id" : "probe-only";
  const verifyHostPeer = vi.fn<(_bundle: string, _fd: number) => unknown>(() => ({
    verifiedPeerPid: 20 + runtimes.length,
    verifiedMode: mode,
    ...capabilities,
  }));
  let readyOverrides: Record<string, unknown> = {};
  const launcher = vi.fn<typeof launchHost>(async (args) => {
    const dir = args[4]!;
    runtimes.push(dir);
    expect(args).toEqual([
      "-ng",
      bundle,
      "--args",
      "--runtime-dir",
      dir,
      "--main-pid",
      String(process.pid),
    ]);
    expect((await NodeFSP.stat(dir)).mode & 0o777).toBe(0o700);
    expect(await NodeFSP.readdir(dir)).toEqual([]);
    const ready = Promise.withResolvers<void>();
    const bound = endpoint(
      NodePath.join(dir, "host.sock"),
      (message, peer) => {
        hostFrames.push(message);
        const { type, id, method } = message as { type: string; id: string; method: string };
        if (type === "authenticate") {
          expect(verifyHostPeer).toHaveBeenLastCalledWith(bundle, expect.any(Number));
          expect(message).toEqual({ type: "authenticate" });
          send(peer, {
            type: "ready",
            hostPid: 20 + runtimes.length,
            verifiedMode: mode,
            supportsObserve: true,
            supportsControl: true,
            ...readyOverrides,
          });
          return;
        }
        if (method === "ping") {
          pingSeen.resolve();
          return;
        }
        const finish = () =>
          send(peer, {
            type: "response",
            id,
            method,
            outcome: { ok: true, result: method === "checkPermissions" ? circle : null },
          });
        if (method === "stopAndResetWorker") void beforeStop().then(finish);
        else finish();
      },
      ready.resolve,
    );
    peerConnections.push(bound);
    await ready.promise;
  });
  const startDriver = vi.fn<typeof startHost>((path, signal, disconnect) =>
    startHost(path, signal, disconnect, {
      launch: launcher,
      connect: connectSocket,
      verifyHostPeer: (bundle, fd) => {
        expect(NodeFS.fstatSync(fd).isSocket()).toBe(true);
        return verifyHostPeer(bundle, fd);
      },
      waitForExit,
      watchdog: {
        intervalMs: 30,
        timeoutMs: 10,
        hasExited,
        schedule: (callback, delay) => {
          timers.set(callback, delay);
          return () => {
            timers.delete(callback);
          };
        },
      },
    }),
  );
  const manager = new Manager(
    { bundle },
    { getEnabled: async () => persisted, setEnabled: writePreference },
    (state) => {
      states.push(state);
      nextState.listener(state);
    },
    async () => {},
    { connectServer, startHost: startDriver },
  );
  onTestFinished(() => manager.quit());
  return {
    manager,
    writePreference,
    launcher,
    waitForExit,
    hostFrames,
    serverFrames,
    runtimes,
    states,
    verifyHostPeer,
    startDriver,
    pingSeen: pingSeen.promise,
    disconnectSeen: disconnectSeen.promise,
    hasExited,
    fireTimer(ms: number) {
      const timer = [...timers].find(([, delay]) => delay === ms)?.[0];
      expect(timer).toBeDefined();
      timers.delete(timer!);
      timer!();
    },
    holdRefreshReply() {
      const reply = Promise.withResolvers<() => void>();
      beforeRefreshReply = reply.resolve;
      return reply.promise;
    },
    overrideReady(fields: Record<string, unknown>) {
      readyOverrides = fields;
    },
    get currentHost() {
      return peerConnections.at(-1)!;
    },
    waitForState: (matches: (state: ComputerUseSnapshot) => boolean) => {
      const found = Promise.withResolvers<ComputerUseSnapshot>();
      nextState.listener = (state) => {
        if (matches(state)) found.resolve(state);
      };
      return found.promise;
    },
    holdNextStop() {
      const entered = Promise.withResolvers<void>();
      const ack = Promise.withResolvers<void>();
      beforeStop = async () => {
        beforeStop = async () => {};
        entered.resolve();
        return ack.promise;
      };
      return { entered: entered.promise, ack: () => ack.resolve() };
    },
    async start() {
      const startup = Promise.withResolvers<void>();
      serverEnabled = false;
      hostConnected = false;
      supportsObserve = false;
      supportsControl = false;
      permissions = null;
      stopPending = false;
      const launch = manager.prepareBackend()!;
      const socket = launch.transport;
      const hostReplies = new Map<string, (outcome: { ok: boolean; result: unknown }) => void>();
      NodeReadline.createInterface({ input: socket, crlfDelay: Infinity }).on("line", (line) => {
        const message: unknown = JSON.parse(line);
        serverFrames.push(message);
        const { type, id, method, params, outcome } = message as {
          type: string;
          id: string;
          method: string;
          params: { enabled: boolean; supportsObserve: boolean; supportsControl: boolean };
          outcome: { ok: boolean; result: unknown };
        };
        const publish = () => send(socket, { type: "stateChanged", snapshot: getSnapshot() });
        if (type === "response") {
          hostReplies.get(id)?.(outcome);
          hostReplies.delete(id);
          return;
        }
        const respond = () => {
          publish();
          send(socket, {
            type: "response",
            id,
            method,
            outcome: { ok: true, result: getSnapshot() },
          });
        };
        const hostRequest = (
          hostMethod: string,
          hostParams: object | null,
          complete: (value: typeof outcome) => void,
        ) => {
          const hostId = `host-${id}`;
          hostReplies.set(hostId, complete);
          send(socket, { type: "request", id: hostId, method: hostMethod, params: hostParams });
        };
        if (method === "setEnabled") {
          serverEnabled = params.enabled;
          const finish = () => {
            respond();
            startup.resolve();
          };
          if (!serverEnabled && hostConnected) {
            hostRequest("stopAndResetWorker", { generation: ++generation }, finish);
          } else finish();
        } else if (method === "refreshPermissions") {
          hostRequest("checkPermissions", null, (reply) => {
            permissions = reply.result as typeof permissions;
            const stale = getSnapshot();
            publish();
            beforeRefreshReply(() =>
              send(socket, {
                type: "response",
                id,
                method,
                outcome: { ok: true, result: stale },
              }),
            );
          });
        } else if (["stop", "hostConnected", "hostDisconnected"].includes(method)) {
          stopPending = true;
          if (method === "hostDisconnected") {
            hostConnected = false;
            supportsObserve = false;
            supportsControl = false;
            permissions = null;
            disconnectSeen.resolve();
            if (options.failDisconnect === false) return respond();
          }
          publish();
          hostRequest("stopAndResetWorker", { generation: ++generation }, (reply) => {
            if (!reply.ok) {
              send(socket, {
                type: "response",
                id,
                method,
                outcome: { ok: false, code: "UNAVAILABLE_HOST" },
              });
              return;
            }
            if (method === "hostConnected") {
              hostConnected = true;
              supportsObserve = params.supportsObserve;
              supportsControl = params.supportsControl;
            }
            stopPending = false;
            respond();
          });
        }
      });
      send(socket, { type: "stateChanged", snapshot: getSnapshot() });
      const published = Promise.withResolvers<void>();
      nextState.listener = (snapshot) => {
        if (snapshot.enabled === persisted && snapshot.hostConnected === persisted)
          published.resolve();
      };
      launch.ready();
      await Promise.all([startup.promise, published.promise]);
      return { launch, peer: socket };
    },
  };
}

describe("Desktop Computer Use", () => {
  it.each([
    "valid",
    "tampered",
    "missing-entry",
    "missing-file",
    "symlink-addon",
    "symlink-plist",
    "invalid-signature",
  ])("requires a verified manifest and native file before loading the addon: %s", async (kind) => {
    const temp = await NodeFSP.realpath(
      await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "y3-manifest-")),
    );
    onTestFinished(() => NodeFSP.rm(temp, { recursive: true, force: true }));
    const contents = NodePath.join(temp, "Y3 Code.app/Contents");
    const host = NodePath.join(contents, "Helpers/Y3 Computer Use Host.app");
    const addon = NodePath.join(host, "Contents/Resources/native.node");
    const plist = NodePath.join(host, "Contents/Info.plist");
    await NodeFSP.mkdir(NodePath.dirname(addon), { recursive: true });
    const entry = NodePath.relative(contents, addon);
    const original = "sealed synthetic addon";
    const hash = NodeCrypto.createHash("sha256").update(original).digest("hex");
    const manifest = JSON.stringify({
      version: 1,
      entries: kind === "missing-entry" ? {} : { [entry]: hash },
    });
    if (kind === "symlink-plist") {
      const external = NodePath.join(temp, "external.plist");
      await NodeFSP.writeFile(external, manifest);
      await NodeFSP.symlink(external, plist);
    } else {
      await NodeFSP.writeFile(plist, manifest);
    }
    if (kind === "symlink-addon") {
      const external = NodePath.join(temp, "external.node");
      await NodeFSP.writeFile(external, original);
      await NodeFSP.symlink(external, addon);
    } else if (kind !== "missing-file") {
      await NodeFSP.writeFile(addon, kind === "tampered" ? "changed" : original);
    }
    const verifySignature = vi.fn(async () => {
      if (kind === "invalid-signature") throw new Error("invalid signature");
    });
    const load = vi.fn(() => ({ verifyHostPeer: vi.fn() }));
    const verify = () =>
      loadVerifiedHostAddon(host, undefined, {
        protectedInstall: async () => true,
        verifySignature,
        extractManifest: (plist) => plist.toString(),
        load,
      });
    if (kind === "valid") {
      await verify();
      expect(verifySignature).toHaveBeenCalledBefore(load);
      expect(load).toHaveBeenCalledExactlyOnceWith(addon);
    } else {
      await expect(verify()).rejects.toThrow("MANIFEST_INTEGRITY_FAILED");
      expect(load).not.toHaveBeenCalled();
    }
  });

  it("does not verify, load, or launch a Host in a user-owned installation", async () => {
    const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "y3-unprotected-"));
    onTestFinished(() => NodeFSP.rm(temp, { recursive: true, force: true }));
    const app = NodePath.join(await NodeFSP.realpath(temp), "Y3 Code.app");
    const host = NodePath.join(app, "Contents/Helpers/Y3 Computer Use Host.app");
    const addon = NodePath.join(host, "Contents/Resources/native.node");
    await NodeFSP.mkdir(NodePath.dirname(addon), { recursive: true });
    await NodeFSP.writeFile(addon, "fixture");
    await NodeFSP.writeFile(NodePath.join(host, "Contents/Info.plist"), "fixture");
    const verifySignature = vi.fn(async () => {});
    const load = vi.fn(() => ({ verifyHostPeer: vi.fn() }));
    const launch = vi.fn<typeof launchHost>();
    const signal = new AbortController().signal;
    const extractManifest = vi.fn(() => "");
    await expect(
      loadVerifiedHostAddon(host, signal, { verifySignature, extractManifest, load }),
    ).rejects.toThrow("INSTALL_NOT_PROTECTED");
    await expect(
      startHost(host, signal, vi.fn(), { launch, connect: connectSocket }),
    ).rejects.toThrow("INSTALL_NOT_PROTECTED");
    expect(verifySignature).not.toHaveBeenCalled();
    expect(extractManifest).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });

  it.each([
    ["integrity", "MANIFEST_INTEGRITY_FAILED"],
    ["unprotected", "INSTALL_NOT_PROTECTED"],
  ] as const)("publishes a %s startup diagnostic without retrying", async (disposition, reason) => {
    const test = fixture();
    await test.start();
    test.startDriver.mockRejectedValueOnce(HostStartupError.forDisposition(disposition));
    await expect(test.manager.setEnabled(true)).rejects.toThrow(reason);
    expect(test.manager.getState()).toMatchObject({
      enabled: false,
      hostConnected: false,
      unsupportedReason: reason,
    });
    expect(test.startDriver).toHaveBeenCalledOnce();
    expect(test.launcher).not.toHaveBeenCalled();
  });

  it("shares concurrent enable and Stop and rejects a response from the retired generation", async () => {
    const test = fixture();
    await test.start();
    const enabling = test.manager.setEnabled(true);
    expect(test.manager.setEnabled(true)).toBe(enabling);
    await enabling;
    expect(test.launcher).toHaveBeenCalledOnce();

    const held = test.holdRefreshReply();
    const refreshed = test.manager.refreshPermissions();
    const rejected = expect(refreshed).rejects.toThrow("UNAVAILABLE_HOST");
    const reply = await held;
    const stopping = test.manager.stop();
    expect(test.manager.stop()).toBe(stopping);
    expect(test.manager.getState()).toMatchObject({ hostConnected: false, stopPending: true });
    await stopping;
    expect(test.launcher).toHaveBeenCalledTimes(2);
    reply();
    await rejected;
    expect(test.manager.getState().permissions).toBeNull();
  });

  it.each([false, true])(
    "revokes on a watchdog timeout (FD fallback=%s)",
    async (failDisconnect) => {
      const test = fixture(true, undefined, { failDisconnect });
      const { peer } = await test.start();
      const closed = Promise.withResolvers<void>();
      peer.once("close", () => closed.resolve());
      await test.manager.refreshPermissions();
      expect(test.manager.getState().permissions).toEqual(circle);
      test.fireTimer(30);
      await test.pingSeen;
      expect(test.hostFrames).toContainEqual(
        expect.objectContaining({ method: "ping", params: null }),
      );
      expect(test.hasExited).toHaveBeenCalledExactlyOnceWith(21);
      test.fireTimer(10);
      expect(test.manager.getState()).toMatchObject({
        hostConnected: false,
        stopPending: true,
        permissions: null,
        activeGrant: null,
        pendingRequest: null,
        externalPairing: { activeCodeExpiresAt: null, activeConnections: [] },
      });
      await expect(test.manager.listEligibleWindows()).rejects.toThrow("UNAVAILABLE_HOST");
      await test.disconnectSeen;
      if (failDisconnect) await closed.promise;
      else expect(peer.destroyed).toBe(false);
      expect(test.serverFrames).toContainEqual(
        expect.objectContaining({ method: "hostDisconnected" }),
      );
      await expect(test.manager.stop()).rejects.toThrow("worker shutdown could not be verified");
      await expect(test.manager.setEnabled(true)).rejects.toThrow("UNAVAILABLE_HOST");
      expect(test.launcher).toHaveBeenCalledOnce();
    },
  );

  it("revokes when the authenticated PID has exited, without opening another connection", async () => {
    const test = fixture(true, undefined, { failDisconnect: false });
    await test.start();
    test.hasExited.mockReturnValue(true);
    test.fireTimer(30);
    expect(test.manager.getState()).toMatchObject({ hostConnected: false, stopPending: true });
    await test.disconnectSeen;
    expect(test.hostFrames).not.toContainEqual(expect.objectContaining({ method: "ping" }));
    expect(test.launcher).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    "retries a clean pre-launch failure only once (retry succeeds=%s)",
    async (succeeds) => {
      const test = fixture();
      await test.start();
      test.startDriver.mockRejectedValueOnce(HostStartupError.forDisposition("retryable"));
      if (!succeeds)
        test.startDriver.mockRejectedValueOnce(HostStartupError.forDisposition("retryable"));
      const enabling = test.manager.setEnabled(true);
      if (succeeds) await expect(enabling).resolves.toMatchObject({ hostConnected: true });
      else await expect(enabling).rejects.toThrow("UNAVAILABLE_HOST");
      expect(test.startDriver).toHaveBeenCalledTimes(2);
      expect(test.manager.getState().stopPending).toBe(false);
    },
  );

  it("cancels a queued enable on Stop without launching a host", async () => {
    const test = fixture();
    await test.start();
    const enabling = expect(test.manager.setEnabled(true)).rejects.toThrow("UNAVAILABLE_HOST");
    await test.manager.stop();
    await enabling;
    expect(test.startDriver).not.toHaveBeenCalled();
  });

  it("cancels a pending clean startup and its retry on disable", async () => {
    const test = fixture();
    await test.start();
    const started = Promise.withResolvers<AbortSignal>();
    const finish = Promise.withResolvers<never>();
    test.startDriver.mockImplementationOnce((_bundle, signal) => {
      started.resolve(signal);
      return finish.promise;
    });
    const enabling = expect(test.manager.setEnabled(true)).rejects.toThrow("UNAVAILABLE_HOST");
    const signal = await started.promise;
    const disabling = test.manager.setEnabled(false);
    expect(signal.aborted).toBe(true);
    expect(test.manager.getState().hostConnected).toBe(false);
    finish.reject(HostStartupError.forDisposition("retryable"));
    await enabling;
    await expect(disabling).resolves.toMatchObject({ enabled: false, stopPending: false });
    expect(test.startDriver).toHaveBeenCalledOnce();
  });

  it.each([
    ["linux", "arm64", true, /Apple Silicon/],
    ["darwin", "x64", true, /Apple Silicon/],
    ["darwin", "arm64", false, /does not include/],
  ] as const)("fails closed on %s/%s (helper=%s)", async (platform, arch, present, reason) => {
    const qualification = await qualifyHost(platform, arch, executable, {
      isDirectory: async () => present,
    });
    const manager = new Manager(
      qualification,
      { getEnabled: async () => true, setEnabled: async () => {} },
      () => {},
      async () => {},
    );
    expect(manager.getState()).toMatchObject({
      supported: false,
      enabled: false,
      unsupportedReason: reason,
    });
    expect(manager.prepareBackend()).toBeUndefined();
    await expect(manager.setEnabled(true)).rejects.toThrow("UNSUPPORTED_PLATFORM");
  });

  it.each([
    { supportsObserve: false, supportsControl: false },
    { supportsObserve: true, supportsControl: false },
    { supportsObserve: true, supportsControl: true },
  ])(
    "caps reported host capabilities at local verification ($supportsObserve, $supportsControl)",
    async ({ supportsObserve, supportsControl }) => {
      const test = fixture(false, { supportsObserve, supportsControl });
      expect(test.manager.getState()).toMatchObject({ enabled: false, activeGrant: null });
      await test.start();
      expect(test.launcher).not.toHaveBeenCalled();
      expect(test.writePreference).not.toHaveBeenCalled();
      const enabled = await test.manager.setEnabled(true);
      expect(enabled).toMatchObject({
        enabled: true,
        hostConnected: true,
        supportsObserve,
        supportsControl,
        activeGrant: null,
      });
      expect(test.writePreference).toHaveBeenCalledWith(true);
      const refreshed = await test.manager.refreshPermissions();
      expect(refreshed.permissions).toEqual(circle);
      expect(test.states.at(-1)?.permissions).toEqual(circle);
      expect(test.hostFrames).toContainEqual(
        expect.objectContaining({ method: "checkPermissions" }),
      );
      await test.manager.quit();
    },
  );

  it("keeps Stop pending until the acknowledged host has disconnected and exited", async () => {
    const test = fixture(true);
    await test.start();
    const initial = test.runtimes[0]!;
    const stopGate = test.holdNextStop();
    const hostSocket = await test.currentHost;
    const closed = Promise.withResolvers<void>();
    hostSocket.once("close", () => closed.resolve());
    const checkingExit = Promise.withResolvers<void>();
    const exited = Promise.withResolvers<boolean>();
    test.waitForExit.mockImplementationOnce(() => {
      checkingExit.resolve();
      return exited.promise;
    });
    onTestFinished(() => exited.resolve(true));
    const stopping = test.manager.stop();
    await stopGate.entered;
    expect(test.manager.getState().stopPending).toBe(true);
    expect((await NodeFSP.stat(initial)).isDirectory()).toBe(true);
    expect(test.waitForExit).not.toHaveBeenCalled();
    const stateBeforeAck = test.states.length;
    stopGate.ack();
    await Promise.race([checkingExit.promise, stopping]);
    expect(test.waitForExit).toHaveBeenCalledExactlyOnceWith(21);
    await closed.promise;
    expect(test.manager.getState()).toMatchObject({ hostConnected: false, stopPending: true });
    expect(test.states.slice(stateBeforeAck).some((state) => !state.stopPending)).toBe(false);
    expect(test.launcher).toHaveBeenCalledOnce();
    exited.resolve(true);
    await expect(stopping).resolves.toMatchObject({
      enabled: true,
      activeGrant: null,
      stopPending: false,
    });
    await expect(NodeFSP.stat(initial)).rejects.toMatchObject({ code: "ENOENT" });
    const restarted = test.runtimes[1]!;
    const quitGate = test.holdNextStop();
    const quit = test.manager.quit();
    await quitGate.entered;
    expect((await NodeFSP.stat(restarted)).isDirectory()).toBe(true);
    quitGate.ack();
    await quit;
    await expect(NodeFSP.stat(restarted)).rejects.toMatchObject({ code: "ENOENT" });
    expect(test.writePreference).not.toHaveBeenCalled();
  });

  it("retains an unconfirmed Stop after an exit timeout until the same PID is confirmed gone", async () => {
    const test = fixture(true);
    await test.start();
    test.waitForExit.mockResolvedValueOnce(false);
    await expect(test.manager.stop()).rejects.toThrow("UNAVAILABLE_HOST");
    expect(test.manager.getState()).toMatchObject({
      activeGrant: null,
      hostConnected: false,
      supportsControl: false,
      stopPending: true,
    });
    await expect(test.manager.setEnabled(true)).rejects.toThrow("UNAVAILABLE_HOST");
    expect(test.launcher).toHaveBeenCalledOnce();
    expect(test.waitForExit).toHaveBeenCalledExactlyOnceWith(21);

    await expect(test.manager.stop()).resolves.toMatchObject({
      hostConnected: true,
      stopPending: false,
    });
    expect(test.waitForExit).toHaveBeenLastCalledWith(21);
    expect(test.launcher).toHaveBeenCalledTimes(2);
  });

  it("revokes immediately on server disconnect and resets the host directly", async () => {
    const test = fixture(true);
    const { peer, launch } = await test.start();
    const gate = test.holdNextStop();
    const revoked = test.waitForState((state) => !state.hostConnected && state.stopPending);
    peer.destroy();
    await revoked;
    await gate.entered;
    expect(test.hostFrames).toContainEqual(
      expect.objectContaining({
        method: "stopAndResetWorker",
        params: { generation: Number.MAX_SAFE_INTEGER },
      }),
    );
    gate.ack();
    await launch.close(false);
    await expect(NodeFSP.stat(test.runtimes[0]!)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("uses a fresh private stream across a backend restart", async () => {
    const test = fixture(true);
    const first = await test.start();
    await first.launch.close();
    const second = await test.start();
    expect(first.peer.destroyed).toBe(true);
    expect(second.peer).not.toBe(first.peer);
    expect(test.manager.getState()).toMatchObject({
      enabled: true,
      activeGrant: null,
      pendingRequest: null,
    });
    expect(test.writePreference).not.toHaveBeenCalled();
    await test.manager.quit();
  });

  it("fails closed when the launcher exits before acknowledging Stop", async () => {
    const test = fixture(true);
    await test.start();
    const gate = test.holdNextStop();
    const stopping = test.manager.stop();
    const failed = expect(stopping).rejects.toThrow("worker shutdown could not be verified");
    await gate.entered;
    const revoked = test.waitForState((state) => !state.hostConnected && state.stopPending);
    (await test.currentHost).destroy();
    await expect(revoked).resolves.toMatchObject({
      activeGrant: null,
      pendingRequest: null,
      permissions: null,
    });
    gate.ack();
    await failed;

    // Even with an exited launcher, Retry Stop must not use PID-only confirmation.
    test.waitForExit.mockResolvedValue(true);
    await expect(test.manager.stop()).rejects.toThrow("worker shutdown could not be verified");
    expect(test.manager.getState().stopPending).toBe(true);
    expect(test.waitForExit).not.toHaveBeenCalled();
    await expect(test.manager.setEnabled(true)).rejects.toThrow("UNAVAILABLE_HOST");
    expect(test.manager.prepareBackend()).toBeUndefined();
    expect(test.launcher).toHaveBeenCalledOnce();
  });

  it("rejects an unverified host before sending any bytes", async () => {
    const test = fixture();
    test.verifyHostPeer.mockReturnValueOnce(undefined);
    await test.start();
    await expect(test.manager.setEnabled(true)).rejects.toThrow("UNAVAILABLE_HOST");
    const host = await test.currentHost;
    if (!host.closed) await new Promise<void>((resolve) => host.once("close", resolve));
    expect(test.hostFrames).toEqual([]);
    expect(test.writePreference).not.toHaveBeenCalled();
    await expect(NodeFSP.stat(test.runtimes[0]!)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([{ hostPid: 42 }, { verifiedMode: "ad-hoc-protected" }])(
    "rejects a ready frame inconsistent with verified peer identity: %o",
    async (fields) => {
      const test = fixture();
      test.overrideReady(fields);
      await test.start();
      await expect(test.manager.setEnabled(true)).rejects.toThrow("UNAVAILABLE_HOST");
      expect(test.hostFrames).toEqual([{ type: "authenticate" }]);
      expect(test.waitForExit).not.toHaveBeenCalled();
      expect(test.serverFrames).not.toContainEqual(
        expect.objectContaining({ method: "hostConnected" }),
      );
      expect(test.writePreference).not.toHaveBeenCalled();
    },
  );

  it("rejects a malformed first server frame without forwarding it", async () => {
    const [requester, server] = NodeStream.duplexPair();
    onTestFinished(() => {
      server.destroy();
    });
    const stateChanged = vi.fn();
    const disconnected = vi.fn();
    const connection = connectServer(requester, new AbortController().signal, {
      stateChanged,
      disconnected,
      hostRequest: vi.fn(),
    });
    send(server, { type: "ready", hostPid: 1 });
    await expect(connection).rejects.toThrow("UNAVAILABLE_HOST");
    expect(stateChanged).not.toHaveBeenCalled();
    expect(disconnected).toHaveBeenCalledOnce();
  });
});
