// @effect-diagnostics nodeBuiltinImport:off -- macOS LaunchServices boundary.
// @effect-diagnostics globalTimers:off -- Host liveness deadlines on the private socket.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeTimers from "node:timers";
import * as NodeModule from "node:module";
import type * as NodeNet from "node:net";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import { ComputerUseHostResponse, type ComputerUseHostRequest } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  connectPrivateSocket,
  connectSocket,
  PrivateChannel,
  privateRuntime,
  unavailable,
  type SocketConnector,
} from "./PrivateChannel.ts";

import { protectedHostInstall } from "./protectedHostInstall.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);

export async function qualifyHost(
  platform: string,
  arch: string,
  executablePath: string,
  deps = { isDirectory: async (path: string) => (await NodeFSP.stat(path)).isDirectory() },
) {
  if (platform !== "darwin" || arch !== "arm64") {
    return { reason: "Computer Use requires Y3 Code Desktop on Apple Silicon macOS." };
  }
  const app = /^(.+\.app)\/Contents\/MacOS\/[^/]+$/.exec(executablePath)?.[1];
  const bundle = app && NodePath.join(app, "Contents/Helpers/Y3 Computer Use Host.app");
  if (!bundle || !(await deps.isDirectory(bundle).catch(() => false))) {
    return { reason: "This copy of Y3 Code does not include the Computer Use Host." };
  }
  return { bundle };
}

const decode = Schema.decodeUnknownOption(ComputerUseHostResponse);
const diagnosticReason = Schema.optional(Schema.Literal("RUN_AS_NODE_NOT_DISABLED"));
const HostReady = Schema.Struct({
  type: Schema.Literal("ready"),
  hostPid: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 2_147_483_647 })),
  verifiedMode: Schema.Literals(["developer-id", "ad-hoc-protected", "probe-only"]),
  supportsObserve: Schema.Boolean,
  supportsControl: Schema.Boolean,
  diagnosticReason,
});
const ready = Schema.decodeUnknownOption(HostReady);
const decodeVerifiedPeer = Schema.decodeUnknownOption(
  HostReady.mapFields(({ hostPid, verifiedMode, supportsObserve, supportsControl }) => ({
    verifiedPeerPid: hostPid,
    verifiedMode,
    supportsObserve,
    supportsControl,
    diagnosticReason,
  })),
);

type StartupDisposition = "retryable" | "blocked" | "integrity" | "unprotected";
export class HostStartupError extends Schema.TaggedError<HostStartupError>()("HostStartupError", {
  disposition: Schema.Literals(["retryable", "blocked", "integrity", "unprotected"]),
  message: Schema.String,
}) {
  static forDisposition(disposition: StartupDisposition) {
    return new HostStartupError({
      disposition,
      message:
        disposition === "unprotected"
          ? "INSTALL_NOT_PROTECTED"
          : disposition === "integrity"
            ? "MANIFEST_INTEGRITY_FAILED"
            : "UNAVAILABLE_HOST",
    });
  }
}

export const isHostStartupError = Schema.is(HostStartupError);

const HOST_PATH = "Helpers/Y3 Computer Use Host.app";
const NATIVE_ENTRY = `${HOST_PATH}/Contents/Resources/native.node`;
const HOST_ID = "io.github.yaoshining.y3code.computer-use-host";
async function verifySignature(bundle: string, signal?: AbortSignal) {
  const desktop = NodePath.dirname(NodePath.dirname(NodePath.dirname(bundle)));
  const opts = { env: {}, signal, timeout: 10_000 };
  const codesign = (args: string[]) => exec("/usr/bin/codesign", args, opts);
  const pid = String(process.pid);
  await codesign(["--verify", pid]);
  await codesign(["--verify", "--deep", "--strict", desktop]);
  const { stderr: main } = await codesign(["-dv", "--verbose=4", pid]);
  const { stderr: sealed } = await codesign(["-dv", "--verbose=4", "--arch", "arm64", desktop]);
  const field = (info: string, name: string) =>
    info
      .split("\n")
      .find((line) => line.startsWith(`${name}=`))
      ?.slice(name.length + 1);
  const hash = field(main, "CDHash");
  const identifier = "io.github.yaoshining.y3code";
  if (
    !hash ||
    hash !== field(sealed, "CDHash") ||
    field(main, "Identifier") !== identifier ||
    field(sealed, "Identifier") !== identifier
  )
    throw unavailable();
  const team = /^TeamIdentifier=([A-Z0-9]{10})$/m.exec(main)?.[1];
  if (!team && !/^CodeDirectory .*flags=0x[\da-f]+\(adhoc(?:,|\))/im.test(main))
    throw unavailable();
  const requirement = `identifier "${HOST_ID}"${team ? ` and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "${team}"` : ""}`;
  await exec(
    "/usr/bin/codesign",
    ["--verify", "--deep", "--strict", "-R", `=${requirement}`, bundle],
    {
      timeout: 10_000,
      env: {},
      signal,
    },
  );
}

function regularFile(root: string, relative: string) {
  if (
    !NodeFS.lstatSync(NodePath.dirname(root)).isDirectory() ||
    !NodeFS.lstatSync(root).isDirectory()
  )
    throw unavailable();
  const segments = relative.split("/");
  let file = root;
  for (const [index, segment] of segments.entries()) {
    file = NodePath.join(file, segment);
    const stat = NodeFS.lstatSync(file);
    if (index === segments.length - 1 ? !stat.isFile() : !stat.isDirectory()) throw unavailable();
  }
  return file;
}

function readRegular(file: string) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Darwin's O_NOFOLLOW_ANY guards all ancestors in the kernel.
  const noFollow = process.platform === "darwin" ? 0x20000000 : O_NOFOLLOW;
  const fd = NodeFS.openSync(file, O_RDONLY | noFollow | O_NONBLOCK);
  try {
    if (!NodeFS.fstatSync(fd).isFile()) throw unavailable();
    return NodeFS.readFileSync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
}

const extractManifest = (plist: Buffer) =>
  NodeChildProcess.execFileSync(
    "/usr/bin/plutil",
    ["-extract", "Y3ComputerUseManifest", "raw", "-expect", "string", "-o", "-", "-"],
    { input: plist, encoding: "utf8", timeout: 5_000, env: {}, stdio: ["pipe", "pipe", "ignore"] },
  );

export async function loadVerifiedHostAddon(
  bundle: string,
  signal?: AbortSignal,
  deps: {
    protectedInstall?: typeof protectedHostInstall;
    verifySignature: typeof verifySignature;
    extractManifest: typeof extractManifest;
    load: (path: string) => { verifyHostPeer: (fd: number) => unknown };
  } = { verifySignature, extractManifest, load: NodeModule.createRequire(import.meta.url) },
) {
  try {
    const contents = NodePath.dirname(NodePath.dirname(bundle));
    if (NodePath.join(contents, HOST_PATH) !== bundle) throw unavailable();
    if (
      !(await (deps.protectedInstall ?? protectedHostInstall)(NodePath.dirname(contents), signal))
    )
      throw HostStartupError.forDisposition("unprotected");
    const plist = `${HOST_PATH}/Contents/Info.plist`;
    regularFile(contents, plist);
    await deps.verifySignature(bundle, signal);
    signal?.throwIfAborted();
    const manifest: { version?: unknown; entries?: unknown } = JSON.parse(
      deps.extractManifest(readRegular(regularFile(contents, plist))),
    );
    const entries = manifest?.entries;
    if (
      manifest?.version !== 1 ||
      !entries ||
      typeof entries !== "object" ||
      Array.isArray(entries)
    )
      throw unavailable();
    for (const [path, hash] of Object.entries(entries)) {
      if (
        path.split("/").some((segment) => !segment || segment === "." || segment === "..") ||
        path.includes("\\") ||
        path.includes("\0") ||
        typeof hash !== "string" ||
        !/^[0-9a-f]{64}$/.test(hash)
      )
        throw unavailable();
    }
    const addon = regularFile(contents, NATIVE_ENTRY);
    const hash = NodeCrypto.createHash("sha256").update(readRegular(addon)).digest("hex");
    if (!Object.hasOwn(entries, NATIVE_ENTRY) || Reflect.get(entries, NATIVE_ENTRY) !== hash)
      throw unavailable();
    return deps.load(addon);
  } catch (error) {
    if (signal?.aborted) throw HostStartupError.forDisposition("retryable");
    if (isHostStartupError(error)) throw error;
    throw HostStartupError.forDisposition("integrity");
  }
}

function socketFd(socket: NodeNet.Socket) {
  // Node has no public fd getter for a connected net.Socket; never substitute another descriptor.
  const fd = (socket as NodeNet.Socket & { _handle?: { fd?: number } })._handle?.fd;
  if (fd === undefined || !Number.isInteger(fd) || fd < 0) throw unavailable();
  return fd;
}

const REQUEST_LIMIT = 16 * 1024;
const EXIT_TIMEOUT_MS = 1_500;

function hasExited(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

async function waitForHostExit(pid: number) {
  const deadline = NodePerfHooks.performance.now() + EXIT_TIMEOUT_MS;
  while (!hasExited(pid)) {
    const remaining = deadline - NodePerfHooks.performance.now();
    if (remaining <= 0) return false;
    await NodeTimersPromises.setTimeout(Math.min(50, remaining));
  }
  return true;
}

export const launchHost = async (args: string[], signal: AbortSignal) => {
  await exec("/usr/bin/open", args, { env: {}, signal, timeout: 5_000 }).catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "EACCES") throw HostStartupError.forDisposition("retryable");
    throw error;
  });
};

const schedule = (callback: () => void, ms: number) => {
  const timer = NodeTimers.setTimeout(callback, ms);
  timer.unref();
  return () => NodeTimers.clearTimeout(timer);
};

export async function startHost(
  bundle: string,
  signal: AbortSignal,
  disconnected: () => void,
  deps: {
    launch: typeof launchHost;
    connect: SocketConnector;
    verifyHostPeer?: (bundle: string, fd: number) => unknown;
    waitForExit?: typeof waitForHostExit;
    watchdog?: {
      intervalMs: number;
      timeoutMs: number;
      schedule?: typeof schedule;
      hasExited?: typeof hasExited;
    };
  } = { launch: launchHost, connect: connectSocket },
) {
  signal.throwIfAborted();
  const addon = deps.verifyHostPeer ? undefined : await loadVerifiedHostAddon(bundle, signal);
  const runtime = await privateRuntime("y3-h-", "host.sock").catch(() => {
    throw HostStartupError.forDisposition("retryable");
  });
  let socket: NodeNet.Socket | undefined;
  let launchRequested = false;
  try {
    if (signal.aborted) throw unavailable();
    launchRequested = true;
    await deps.launch(
      ["-ng", bundle, "--args", "--runtime-dir", runtime.dir, "--main-pid", String(process.pid)],
      signal,
    );
    const connection = await connectPrivateSocket(runtime.path, deps.connect, signal);
    socket = connection;
    const fd = socketFd(connection);
    const verified = decodeVerifiedPeer(
      deps.verifyHostPeer ? deps.verifyHostPeer(bundle, fd) : addon?.verifyHostPeer(fd),
    );
    if (Option.isNone(verified)) throw unavailable();
    const { verifiedPeerPid, verifiedMode } = verified.value;
    const closed = new Promise<void>((resolve) => connection.once("close", () => resolve()));
    let handshake: typeof HostReady.Type | undefined;
    let armed = false;
    let cancelTimer: (() => void) | undefined;
    const notifyDisconnect = () => {
      if (!armed) return;
      armed = false;
      cancelTimer?.();
      if (!signal.aborted) disconnected();
    };
    const peer = new PrivateChannel(connection, {
      initialize: { type: "authenticate" },
      signal,
      isReady: (value) => {
        const result = ready(value);
        if (
          Option.isNone(result) ||
          result.value.hostPid !== verifiedPeerPid ||
          result.value.verifiedMode !== verifiedMode
        )
          return false;
        handshake = result.value;
        return true;
      },
      decode: (value) => Option.getOrUndefined(decode(value)),
      onMessage: () => peer.close(),
      onClose: () => {
        notifyDisconnect();
        void runtime.cleanup();
      },
      maxFrameBytes: 5 * 1024 * 1024,
    });
    await peer.waitUntilReady();
    if (!handshake || connection.destroyed || signal.aborted) throw unavailable();
    const watchdog = deps.watchdog;
    const armTimer = watchdog?.schedule ?? schedule;
    const failHealth = () => {
      peer.close();
      notifyDisconnect();
    };
    const checkHealth = () => {
      if ((watchdog?.hasExited ?? hasExited)(verifiedPeerPid)) return failHealth();
      cancelTimer = armTimer(failHealth, watchdog?.timeoutMs ?? 1_000);
      void peer
        .call({ type: "request", method: "ping", params: null }, REQUEST_LIMIT)
        .then((response) => {
          if (!armed || connection.destroyed) return;
          cancelTimer?.();
          const pong = Option.getOrUndefined(decode(response));
          if (
            pong?.method !== "ping" ||
            !pong.outcome.ok ||
            pong.outcome.result.verifiedMode !== verifiedMode
          )
            return failHealth();
          cancelTimer = armTimer(checkHealth, watchdog?.intervalMs ?? 2_000);
        }, failHealth);
    };
    armed = true;
    connection.once("end", failHealth);
    connection.once("error", failHealth);
    cancelTimer = armTimer(checkHealth, watchdog?.intervalMs ?? 2_000);
    const supportsObserve =
      verifiedMode !== "probe-only" && handshake.supportsObserve && verified.value.supportsObserve;
    let stopAckReceived = false;
    let activityRevision = 0;
    return {
      diagnosticReason: verified.value.diagnosticReason ?? handshake.diagnosticReason,
      supportsObserve,
      supportsControl:
        supportsObserve && handshake.supportsControl && verified.value.supportsControl,
      waitForExit: () => (deps.waitForExit ?? waitForHostExit)(verifiedPeerPid),
      get stopAckReceived() {
        return stopAckReceived;
      },
      request: async (request: ComputerUseHostRequest) => {
        const revision = ++activityRevision;
        stopAckReceived = false;
        // PrivateChannel matches the response id and method; the codec validates its result.
        const response = (await peer.call(request, REQUEST_LIMIT)) as ComputerUseHostResponse;
        if (
          request.method === "stopAndResetWorker" &&
          response.outcome.ok &&
          revision === activityRevision
        ) {
          stopAckReceived = true;
        }
        return response;
      },
      close: async () => {
        armed = false;
        cancelTimer?.();
        peer.close();
        await closed;
        await runtime.cleanup();
      },
    };
  } catch (error) {
    socket?.destroy();
    await runtime.cleanup();
    // Once LaunchServices receives the request, a rejected handshake isn't proof of exit.
    throw isHostStartupError(error)
      ? error
      : HostStartupError.forDisposition(launchRequested ? "blocked" : "retryable");
  }
}
