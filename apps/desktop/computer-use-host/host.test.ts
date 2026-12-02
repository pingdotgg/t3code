// @effect-diagnostics nodeBuiltinImport:off -- Compile the macOS native identity predicate in isolation.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeStream from "node:stream";
import { describe, expect, it, vi } from "vite-plus/test";
import type {
  ComputerUseHostRequest,
  ComputerUseTargetWindow,
} from "../../../packages/contracts/src/computerUse.ts";
import { serveHost } from "./host.ts";
import { isAuthenticateFrame, verifiedPeer } from "./peerAuth.ts";
import { HostSession, type Element, type HostWorker } from "./session.ts";
import { spawnPrivateWorker, type NativeHost } from "./workerAdapter.ts";

const target: ComputerUseTargetWindow = {
  pid: 123,
  processStartTimeMs: 1_002.5,
  bundleId: "example.Fixture",
  appName: "Fixture",
  windowId: 4,
  title: "Example",
};
const button: Element = {
  refId: "button",
  role: "AXButton",
  actionNames: ["AXPress"],
  enabled: true,
  editable: false,
  token: "driver-token",
};
const field: Element = {
  refId: "field",
  role: "AXTextField",
  actionNames: [],
  enabled: true,
  editable: true,
  token: "driver-field",
};
const secret = "Sensitive fixture data";

type RequestBody<T = ComputerUseHostRequest> = T extends ComputerUseHostRequest
  ? Omit<T, "type" | "id">
  : never;

const setup = () => {
  const dispatch = vi.fn<() => Promise<"confirmed" | "refused" | "unconfirmed">>(
    async () => "confirmed",
  );
  const worker = {
    checkPermissions: vi.fn(async () => ({
      accessibility: true,
      screenRecording: true,
      responsibleBundleId: null,
      responsiblePid: null,
      checkedAt: "2025-01-01T00:00:00.000Z",
    })),
    listWindows: vi.fn(async () => [target, { ...target, bundleId: "com.apple.Terminal" }]),
    verifyWindow: vi.fn(
      async (value: ComputerUseTargetWindow) =>
        value.processStartTimeMs === target.processStartTimeMs &&
        value.windowId === target.windowId,
    ),
    observe: vi.fn(async () => ({
      elements: [
        button,
        field,
        { ...field, refId: "password", subrole: "AXSecureTextField", label: secret },
      ],
    })),
    prepareAction: vi.fn<HostWorker["prepareAction"]>(async () => dispatch),
    stop: vi.fn<HostWorker["stop"]>(async () => {}),
  } satisfies HostWorker;
  const session = new HostSession(() => worker);
  const respond = (request: RequestBody) =>
    session.respond({ type: "request", id: "test-id", ...request });
  const observe = async (generation = 1) => {
    const reply = await respond({
      method: "getWindowState",
      params: { target, generation, screenshot: false },
    });
    if (reply.method !== "getWindowState" || !reply.outcome.ok)
      throw new Error("fixture observation failed");
    return reply.outcome.result;
  };
  return { worker, respond, observe, dispatch, session };
};

const action = (snapshotId: string, refId = button.refId, generation = 1) =>
  ({
    method: "clickControl",
    params: { target, generation, snapshotId, refId },
  }) as const;
const denied = (code: string) => ({ outcome: { ok: false, code } });

// oxlint-disable-next-line t3code/no-global-process-runtime -- The native compile fixture requires the real macOS SDK.
if (NodeOS.platform() === "darwin") {
  const runNativeProbe = (input: string, prepare?: (dir: string) => void) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "y3-native-probe-"));
    const probe = NodePath.join(dir, "peer-test");
    try {
      NodeChildProcess.execFileSync(
        "/usr/bin/xcrun",
        [
          "clang",
          "-fobjc-arc",
          "-x",
          "objective-c",
          "-I",
          import.meta.dirname,
          "-framework",
          "Foundation",
          "-framework",
          "Security",
          "-lbsm",
          "-o",
          probe,
          "-",
        ],
        { input },
      );
      prepare?.(dir);
      NodeChildProcess.execFileSync(probe, [NodeFS.realpathSync(dir)]);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  };

  it("requires the exact live signing identifier even when Team ID and CDHash match", () => {
    runNativeProbe(`
        #import "peerVerification.h"
        int main(void) {
          @autoreleasepool {
            NSMutableDictionary *sidecar = [@{
              (__bridge NSString *)kSecCodeInfoIdentifier: @"node",
              (__bridge NSString *)kSecCodeInfoTeamIdentifier: @"0123456789",
              (__bridge NSString *)kSecCodeInfoUnique: [@"fixture" dataUsingEncoding:NSUTF8StringEncoding],
            } mutableCopy];
            NSMutableDictionary *main = [sidecar mutableCopy];
            main[(__bridge NSString *)kSecCodeInfoIdentifier] = @"io.github.yaoshining.y3code";
            NSMutableDictionary *host = [sidecar mutableCopy];
            host[(__bridge NSString *)kSecCodeInfoIdentifier] = @"io.github.yaoshining.y3code.computer-use-host";
            return !(matchesBundleSignature(main, main, MAIN_ID) &&
                     matchesBundleSignature(host, host, HOST_ID) &&
                     !matchesBundleSignature(sidecar, main, MAIN_ID) &&
                     !matchesBundleSignature(host, main, MAIN_ID) &&
                     !matchesBundleSignature(main, host, HOST_ID) &&
                     !matchesBundleSignature(sidecar, sidecar, MAIN_ID));
          }
        }
    `);
  });

  it("protects strict ancestors or an immutable system Applications bundle, rejecting user-owned and escaping entries", () => {
    runNativeProbe(`
        #import "peerVerification.h"
        int main(int argc, char **argv) {
          @autoreleasepool {
            NSString *root = @(argv[1]);
            NSString *bundle = [root stringByAppendingPathComponent:@"Fixture.app"];
            if (mkdir(bundle.fileSystemRepresentation, 0755)) return 1;
            NSString *target = [bundle stringByAppendingPathComponent:@"Resources"];
            if (mkdir(target.fileSystemRepresentation, 0755)) return 2;
            NSString *inside = [bundle stringByAppendingPathComponent:@"inside"];
            NSString *outside = [bundle stringByAppendingPathComponent:@"outside"];
            if (symlink("Resources", inside.fileSystemRepresentation) ||
                symlink("../Fixture.app/Resources", outside.fileSystemRepresentation)) return 3;
            return !(!protectedEntry(bundle) && containedBundleLink(inside, bundle) &&
                     !containedBundleLink(outside, bundle));
          }
        }
    `);
  });

  it("rejects mutation ACLs but permits a read grant and no ACL", () => {
    runNativeProbe(
      `
        #import "peerVerification.h"
        int main(int argc, char **argv) {
          NSString *root = @(argv[1]);
          return !(noMutationACL([root stringByAppendingPathComponent:@"plain"].fileSystemRepresentation) &&
              noMutationACL([root stringByAppendingPathComponent:@"read"].fileSystemRepresentation) &&
              !noMutationACL([root stringByAppendingPathComponent:@"modify"].fileSystemRepresentation));
        }
      `,
      (dir) => {
        const files = ["plain", "read", "modify"].map((name) => NodePath.join(dir, name));
        for (const file of files) NodeFS.writeFileSync(file, "");
        NodeChildProcess.execFileSync("/bin/chmod", ["+a", "everyone allow read", files[1]!]);
        NodeChildProcess.execFileSync("/bin/chmod", [
          "+a",
          "everyone allow write,delete,writesecurity",
          files[2]!,
        ]);
      },
    );
  });

  it("refuses a 0775 Applications install without uchg before spawning even a probe", () => {
    runNativeProbe(`
        #define main launcher_main
        #import "launcher.m"
        #undef main
        int main(void) {
          @autoreleasepool {
            // A standard user has no current W_OK on a root:admin 0775 directory.
            struct stat applications = { .st_uid = 0, .st_mode = S_IFDIR | 0775 };
            struct stat bundle = { .st_uid = 0, .st_mode = S_IFDIR | 0755 };
            bool locked = protectedApplicationsAnchor(applications, bundle, true);
            if (locked || protectedStat("/Applications", applications)) return 1;
            if (runWorker(-1, @"/Applications/Fixture.app", @"/", @{
                @"installProtected": @(locked), @"verifiedMode": @"probe-only"
            }) != INSTALL_NOT_PROTECTED) return 2;
            bundle.st_flags = UF_IMMUTABLE;
            return !protectedApplicationsAnchor(applications, bundle, true);
          }
        }
    `);
  });

  it("hashes regular files by descriptor and rejects traversal, symlinks and changed or missing bytes", () => {
    runNativeProbe(`
        #import "manifestVerification.h"
        int main(int argc, char **argv) {
          @autoreleasepool {
            int root = open(argv[1], O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
            if (root < 0 || mkdirat(root, "assets", 0755)) return 1;
            int file = openat(root, "assets/source", O_WRONLY | O_CREAT, 0644);
            if (file < 0 || write(file, "abc", 3) != 3) return 2;
            close(file);
            if (symlinkat("source", root, "assets/link") || symlinkat("assets", root, "indir")) return 3;
            NSString *hash = @"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
            if (!manifestEntryMatches(root, @"assets/source", hash, false) ||
                  manifestEntryMatches(root, @"assets/source", hash, true) ||
                  manifestEntryMatches(root, @"assets/link", hash, false) ||
                  manifestEntryMatches(root, @"indir/source", hash, false) ||
                  manifestEntryMatches(root, @"assets/../assets/source", hash, false) ||
                  manifestEntryMatches(root, @"assets/missing", hash, false)) return 4;
            file = openat(root, "assets/source", O_WRONLY | O_TRUNC);
            if (file < 0 || write(file, "xyz", 3) != 3) return 5;
            close(file);
            bool valid = manifestEntryMatches(root, @"assets/source", hash, false);
            close(root);
            return valid;
          }
        }
    `);
  });

  it("distinguishes ambiguous AX dispatch from confirmed success and definite refusal", () => {
    runNativeProbe(`
        #import "axOutcome.h"
        int main(void) {
          @autoreleasepool {
            return !([axDispatchOutcome(kAXErrorCannotComplete) isEqualToString:@"unconfirmed"] &&
                     [axDispatchOutcome(kAXErrorSuccess) isEqualToString:@"confirmed"] &&
                     [axDispatchOutcome(kAXErrorActionUnsupported) isEqualToString:@"refused"] &&
                     [axDispatchOutcome(kAXErrorAttributeUnsupported) isEqualToString:@"refused"] &&
                     [axDispatchOutcome(kAXErrorInvalidUIElement) isEqualToString:@"refused"]);
          }
        }
    `);
  });
}

describe("host protocol", () => {
  it("returns permissions and verified windows and only accepts opaque handles from the latest snapshot once", async () => {
    const { respond, observe, dispatch } = setup();
    await expect(respond({ method: "checkPermissions", params: null })).resolves.toMatchObject({
      outcome: { ok: true, result: { accessibility: true } },
    });
    await expect(respond({ method: "listWindows", params: null })).resolves.toMatchObject({
      outcome: { ok: true, result: [target] },
    });
    const snapshot = await observe();
    expect(snapshot.elements.map((item) => item.refId)).toEqual(["button", "field"]);
    expect(JSON.stringify(snapshot)).not.toContain("driver-token");
    expect(JSON.stringify(snapshot)).not.toContain(secret);
    await expect(respond(action(snapshot.snapshotId))).resolves.toMatchObject({
      outcome: { ok: true, result: "confirmed" },
    });
    await expect(respond(action(snapshot.snapshotId))).resolves.toMatchObject(
      denied("STALE_ELEMENT"),
    );
    const fresh = await observe();
    await expect(
      respond({
        method: "enterText",
        params: {
          target,
          generation: 1,
          snapshotId: fresh.snapshotId,
          refId: "field",
          text: secret,
        },
      }),
    ).resolves.toMatchObject({ outcome: { ok: true, result: "confirmed" } });
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it("fails closed for denied windows, stale process starts, secure controls and unsupported live routes", async () => {
    const { respond, observe, worker, dispatch } = setup();
    const stale = { ...target, processStartTimeMs: target.processStartTimeMs - 0.001 };
    await expect(
      respond({
        method: "getWindowState",
        params: { target: stale, generation: 1, screenshot: true },
      }),
    ).resolves.toMatchObject(denied("STALE_TARGET"));
    const passwordManager = { ...target, bundleId: "com.1password.1password" };
    await expect(
      respond({
        method: "getWindowState",
        params: { target: passwordManager, generation: 1, screenshot: true },
      }),
    ).resolves.toMatchObject(denied("DENYLISTED_TARGET"));
    expect(worker.observe).not.toHaveBeenCalled();
    const snapshot = await observe();
    await expect(respond(action(snapshot.snapshotId, "password"))).resolves.toMatchObject(
      denied("STALE_ELEMENT"),
    );
    expect(worker.prepareAction).not.toHaveBeenCalled();
    worker.prepareAction.mockResolvedValueOnce(undefined);
    await expect(respond(action((await observe()).snapshotId))).resolves.toMatchObject(
      denied("UNSUPPORTED_BACKGROUND_ACTION"),
    );
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("cancels pending input immediately and acknowledges Stop only after the worker has exited", async () => {
    const { respond, observe, worker, dispatch } = setup();
    const preflight = Promise.withResolvers<Awaited<ReturnType<HostWorker["prepareAction"]>>>();
    const entered = Promise.withResolvers<void>();
    const shutdown = Promise.withResolvers<void>();
    const stopping = Promise.withResolvers<void>();
    worker.prepareAction.mockImplementationOnce(() => {
      entered.resolve();
      return preflight.promise;
    });
    worker.stop.mockImplementationOnce(() => {
      stopping.resolve();
      return shutdown.promise;
    });
    const pending = respond(action((await observe()).snapshotId));
    await entered.promise;
    let acknowledged = false;
    const stop = respond({ method: "stopAndResetWorker", params: { generation: 1 } }).then(
      (reply) => {
        acknowledged = true;
        return reply;
      },
    );
    await expect(pending).resolves.toMatchObject(denied("REVOKED_OR_STOPPED"));
    await expect(respond(action("previous"))).resolves.toMatchObject(denied("REVOKED_OR_STOPPED"));
    await expect(respond(action("future", "button", 2))).resolves.toMatchObject(
      denied("BUSY_IN_FLIGHT"),
    );
    await stopping.promise;
    expect(worker.stop).toHaveBeenCalledOnce();
    expect(acknowledged).toBe(false);
    preflight.resolve(dispatch);
    shutdown.resolve();
    await expect(stop).resolves.toMatchObject({ outcome: { ok: true, result: null } });
    expect(dispatch).not.toHaveBeenCalled();
    await expect(
      respond(action((await observe(2)).snapshotId, "button", 2)),
    ).resolves.toMatchObject({ outcome: { ok: true, result: "confirmed" } });
  });

  it("does not retry an unconfirmed action", async () => {
    const { respond, observe, dispatch } = setup();
    dispatch.mockResolvedValueOnce("unconfirmed");
    const request = action((await observe()).snapshotId);
    await expect(respond(request)).resolves.toMatchObject({
      outcome: { ok: true, result: "unconfirmed" },
    });
    await expect(respond(request)).resolves.toMatchObject(denied("STALE_ELEMENT"));
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("limits probe-only sessions to permissions, ping, and Stop", async () => {
    const { worker } = setup();
    const start = vi.fn(() => worker);
    const session = new HostSession(start, "probe-only");
    const ping = { type: "request", id: "ping", method: "ping", params: null } as const;
    await expect(session.respond(ping)).resolves.toEqual({
      type: "response",
      id: "ping",
      method: "ping",
      outcome: { ok: true, result: { pong: true, generation: 0, verifiedMode: "probe-only" } },
    });
    expect(start).not.toHaveBeenCalled();
    expect([session.supportsObserve, session.supportsControl]).toEqual([false, false]);
    for (const request of [
      { method: "listWindows", params: null },
      { method: "getWindowState", params: { generation: 1, target, screenshot: true } },
      action("unused"),
      { method: "enterText", params: { ...action("unused").params, text: "fixture" } },
    ] satisfies RequestBody[]) {
      await expect(
        session.respond({ type: "request", id: "probe", ...request }),
      ).resolves.toMatchObject(denied("UNAVAILABLE_HOST"));
    }
    expect(worker.checkPermissions).not.toHaveBeenCalled();
    await expect(
      session.respond({ type: "request", id: "probe", method: "checkPermissions", params: null }),
    ).resolves.toMatchObject({ outcome: { ok: true } });
    await expect(
      session.respond({
        type: "request",
        id: "stop",
        method: "stopAndResetWorker",
        params: { generation: 1 },
      }),
    ).resolves.toMatchObject({ outcome: { ok: true, result: null } });
    await expect(session.respond(ping)).resolves.toMatchObject({
      outcome: { result: { generation: 1 } },
    });
    expect(worker.checkPermissions).toHaveBeenCalledOnce();
  });

  it("acknowledges Stop only after the dispatched AX call drains and the worker exits", async () => {
    const { respond, observe, worker, dispatch } = setup();
    const dispatched = Promise.withResolvers<void>();
    const completed = Promise.withResolvers<"confirmed">();
    const stopped = Promise.withResolvers<void>();
    const shutdown = Promise.withResolvers<void>();
    dispatch.mockImplementationOnce(() => {
      dispatched.resolve();
      return completed.promise;
    });
    worker.stop.mockImplementationOnce(() => {
      stopped.resolve();
      return shutdown.promise;
    });
    const snapshot = await observe();
    const pending = respond(action(snapshot.snapshotId));
    await dispatched.promise;
    await expect(respond({ method: "ping", params: null })).resolves.toMatchObject({
      outcome: { ok: true, result: { pong: true, generation: 1, verifiedMode: "developer-id" } },
    });
    const ack = vi.fn();
    const stop = respond({ method: "stopAndResetWorker", params: { generation: 1 } }).then(ack);
    await expect(pending).resolves.toMatchObject(denied("REVOKED_OR_STOPPED"));
    await expect(respond(action(snapshot.snapshotId))).resolves.toMatchObject(
      denied("REVOKED_OR_STOPPED"),
    );
    expect(worker.stop).not.toHaveBeenCalled();
    expect(ack).not.toHaveBeenCalled();
    completed.resolve("confirmed");
    await stopped.promise;
    expect(ack).not.toHaveBeenCalled();
    shutdown.resolve();
    await stop;
    expect(ack).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: { ok: true, result: null } }),
    );
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("does not acknowledge a Stop that leaves a newer worker generation active", async () => {
    const { respond, observe, worker } = setup();
    await observe();
    await expect(
      respond({ method: "stopAndResetWorker", params: { generation: 0 } }),
    ).resolves.toMatchObject(denied("REVOKED_OR_STOPPED"));
    expect(worker.stop).not.toHaveBeenCalled();
  });

  it("does not expose payloads in failures and never starts again after unproven Stop", async () => {
    const { respond, observe, worker } = setup();
    worker.prepareAction.mockRejectedValueOnce(new Error(secret));
    expect(await respond(action((await observe()).snapshotId))).toMatchObject(
      denied("UNAVAILABLE_HOST"),
    );
    worker.stop.mockRejectedValueOnce(new Error(secret));
    const stop = await respond({ method: "stopAndResetWorker", params: { generation: 1 } });
    expect(stop).toMatchObject(denied("UNAVAILABLE_HOST"));
    expect(JSON.stringify(stop)).not.toContain(secret);
    worker.checkPermissions.mockClear();
    await expect(respond({ method: "checkPermissions", params: null })).resolves.toMatchObject(
      denied("UNAVAILABLE_HOST"),
    );
    expect(worker.checkPermissions).not.toHaveBeenCalled();
  });
});

describe("native launcher evidence policy", () => {
  const evidence = { verifiedPeerPid: 123, securityFusesVerified: true };

  it.each([
    ["developer-id", true, true, "developer-id", undefined],
    ["developer-id", true, false, "probe-only", "RUN_AS_NODE_NOT_DISABLED"],
    ["ad-hoc", true, true, "ad-hoc-protected", undefined],
    ["ad-hoc", true, false, "probe-only", "RUN_AS_NODE_NOT_DISABLED"],
  ] as const)(
    "classifies %s (protected %s, fuse disabled %s)",
    (signatureMode, installProtected, securityFusesVerified, mode, reason) => {
      const peer = verifiedPeer({
        ...evidence,
        signatureMode,
        installProtected,
        securityFusesVerified,
      });
      expect(peer).toEqual({
        verifiedPeerPid: 123,
        verifiedMode: mode,
        supportsObserve: mode !== "probe-only",
        supportsControl: mode !== "probe-only",
        ...(reason ? { diagnosticReason: reason } : {}),
      });
    },
  );

  it("rejects missing native evidence (including failed UID/CDHash checks) and never trusts socket metadata", () => {
    expect(verifiedPeer(undefined)).toBeUndefined();
    expect(
      verifiedPeer({ ...evidence, signatureMode: "ad-hoc", installProtected: false }),
    ).toBeUndefined();
    expect(verifiedPeer({ verifiedPeerPid: 123, verifiedMode: "developer-id" })).toBeUndefined();
    expect(
      verifiedPeer({
        ...evidence,
        verifiedPeerPid: -1,
        signatureMode: "ad-hoc",
        installProtected: true,
      }),
    ).toBeUndefined();
    expect(isAuthenticateFrame({ type: "authenticate" })).toBe(true);
    expect(isAuthenticateFrame({ type: "authenticate", token: "a".repeat(64) })).toBe(false);
    expect(isAuthenticateFrame({ type: "authenticate", verifiedMode: "developer-id" })).toBe(false);
  });
});

describe("strict AX adapter", () => {
  function setupAdapter() {
    const workerPid = 456;
    const here = {
      bundleId: target.bundleId,
      appName: target.appName,
      processStartTimeMs: target.processStartTimeMs,
      parentPid: process.pid,
    };
    const native = {
      inspect: vi.fn(() => here),
      windowOwner: vi.fn(async () => target.pid),
      cancelAxActions: vi.fn(),
      children: vi.fn().mockReturnValueOnce([]).mockReturnValue([workerPid]),
      listWindows: vi.fn(async () => [target]),
      terminateWorker: vi.fn(() => true),
      ax_snapshot: vi.fn<NativeHost["ax_snapshot"]>(async () => [
        button,
        { ...field, role: "AXTextArea", value: secret },
      ]),
      ax_press: vi.fn<NativeHost["ax_press"]>(async () => "confirmed"),
      ax_set_value: vi.fn<NativeHost["ax_set_value"]>(async () => "confirmed"),
    } satisfies NativeHost;
    const driver = {
      callTool: vi.fn(async (_method: string, _input: string) => ({
        structuredJson: JSON.stringify({
          accessibility: true,
          screen_recording: true,
          source: {
            responsible_bundle_id: "io.github.yaoshining.y3code.computer-use-host",
            responsible_pid: 100,
          },
        }),
      })),
      shutdown: vi.fn(async () => {}),
      uniffiDestroy: vi.fn(),
    };
    const session = new HostSession(() =>
      spawnPrivateWorker(
        {
          CuaDriver: { createPrivateWorker: () => driver },
          SessionPermissionMode: { Standard: 0 },
        },
        native,
        100,
        "/resources",
        "/runtime",
      ),
    );
    const respond = (request: RequestBody) =>
      session.respond({ ...request, id: "adapter", type: "request" });
    const snapshot = async () => {
      const reply = await respond({
        method: "getWindowState",
        params: { target, generation: 1, screenshot: false },
      });
      if (reply.method !== "getWindowState" || !reply.outcome.ok)
        throw new Error("expected snapshot");
      expect(JSON.stringify(reply)).not.toContain(secret);
      return reply.outcome.result.snapshotId;
    };
    const identity = [target.pid, target.processStartTimeMs, target.windowId, target.bundleId];
    return { native, driver, respond, snapshot, identity, session };
  }

  it("answers a wire ping while a native AX snapshot outlasts the watchdog deadline", async () => {
    const { native, session } = setupAdapter();
    const entered = Promise.withResolvers<void>();
    const snapshot = Promise.withResolvers<readonly Element[]>();
    native.ax_snapshot.mockImplementationOnce(() => {
      entered.resolve();
      return snapshot.promise;
    });
    const stdin = new NodeStream.PassThrough();
    const stdout = new NodeStream.PassThrough();
    const output = NodeReadline.createInterface({ input: stdout });
    const lines = output[Symbol.asyncIterator]();
    const peer = verifiedPeer({
      verifiedPeerPid: 100,
      signatureMode: "developer-id",
      installProtected: true,
      securityFusesVerified: true,
    })!;
    const exit = vi.fn();
    vi.useFakeTimers();
    const end = serveHost(session, peer, 100, stdin, stdout, exit);
    const send = (frame: object) => stdin.write(`${JSON.stringify(frame)}\n`);
    try {
      send({ type: "authenticate" });
      expect(JSON.parse((await lines.next()).value)).toMatchObject({ type: "ready" });
      send({
        type: "request",
        id: "ax",
        method: "getWindowState",
        params: {
          target,
          generation: 1,
          screenshot: false,
        },
      });
      await entered.promise;
      const disconnected = vi.fn();
      const deadline = setTimeout(disconnected, 1000);
      send({ type: "request", id: "ping", method: "ping", params: null });
      expect(JSON.parse((await lines.next()).value)).toMatchObject({
        id: "ping",
        outcome: { ok: true, result: { pong: true } },
      });
      clearTimeout(deadline);
      await vi.advanceTimersByTimeAsync(1250);
      expect(disconnected).not.toHaveBeenCalled();
      expect(exit).not.toHaveBeenCalled();
      snapshot.resolve([button]);
      expect(JSON.parse((await lines.next()).value)).toMatchObject({
        id: "ax",
        outcome: { ok: true },
      });
    } finally {
      end();
      output.close();
      vi.useRealTimers();
    }
  });

  it("dispatches only native AXPress and refuses an unsupported live action", async () => {
    const { native, driver, respond, snapshot, identity } = setupAdapter();
    await expect(respond(action(await snapshot()))).resolves.toMatchObject({
      outcome: { ok: true, result: "confirmed" },
    });
    native.ax_press.mockResolvedValueOnce("refused");
    await expect(respond(action(await snapshot()))).resolves.toMatchObject(
      denied("UNSUPPORTED_BACKGROUND_ACTION"),
    );
    expect(native.ax_press.mock.calls).toEqual([
      [...identity, button.token],
      [...identity, button.token],
    ]);
    expect(driver.callTool.mock.calls.every(([method]) => method === "check_permissions")).toBe(
      true,
    );
    expect(native.ax_set_value).not.toHaveBeenCalled();
  });

  it.each(["confirmed", "unconfirmed", "refused"] as const)(
    "returns %s from exactly one native AXValue dispatch",
    async (outcome) => {
      const { native, driver, respond, snapshot, identity } = setupAdapter();
      native.ax_set_value.mockResolvedValueOnce(outcome);
      const request = {
        method: "enterText",
        params: {
          target,
          generation: 1,
          refId: field.refId,
          snapshotId: await snapshot(),
          text: `${secret}\nline 2`,
        },
      } as const;
      const reply = await respond(request);
      expect(reply).toMatchObject(
        outcome === "refused"
          ? denied("UNSUPPORTED_BACKGROUND_ACTION")
          : { outcome: { ok: true, result: outcome } },
      );
      expect(JSON.stringify(reply)).not.toContain(secret);
      await expect(respond(request)).resolves.toMatchObject(denied("STALE_ELEMENT"));
      expect(native.ax_set_value.mock.calls).toEqual([
        [...identity, field.token, request.params.text],
      ]);
      expect(native.ax_press).not.toHaveBeenCalled();
      expect(driver.callTool.mock.calls.every(([method]) => method === "check_permissions")).toBe(
        true,
      );
    },
  );

  it("does not dispatch AXValue for secure or non-editable snapshot elements", async () => {
    const { native, respond, snapshot } = setupAdapter();
    const enter = (snapshotId: string, refId: string) =>
      respond({
        method: "enterText",
        params: { target, generation: 1, refId, snapshotId, text: secret },
      });
    native.ax_snapshot.mockResolvedValueOnce([
      { ...field, subrole: "AXSecureTextField", value: secret },
    ]);
    await expect(enter(await snapshot(), field.refId)).resolves.toMatchObject(
      denied("STALE_ELEMENT"),
    );
    native.ax_snapshot.mockResolvedValueOnce([{ ...field, editable: false, value: secret }]);
    await expect(enter(await snapshot(), field.refId)).resolves.toMatchObject(
      denied("UNSUPPORTED_BACKGROUND_ACTION"),
    );
    expect(native.ax_set_value).not.toHaveBeenCalled();
  });

  it("never forwards native or screenshot failure payloads", async () => {
    const { native, driver, respond } = setupAdapter();
    const request = {
      method: "getWindowState",
      params: { target, generation: 1, screenshot: true },
    } as const;
    native.ax_snapshot.mockRejectedValueOnce(new Error(secret));
    const failure = await respond(request);
    expect(failure).toMatchObject(denied("UNAVAILABLE_HOST"));
    expect(JSON.stringify(failure)).not.toContain(secret);
    const png = "iVBORw0KGgoCuaFixture";
    driver.callTool.mockImplementationOnce(async () => ({
      structuredJson: JSON.stringify({
        accessibility: true,
        screen_recording: true,
        source: {
          responsible_bundle_id: "io.github.yaoshining.y3code.computer-use-host",
          responsible_pid: 100,
        },
      }),
    }));
    driver.callTool.mockRejectedValueOnce(new Error(png));
    const response = await respond(request);
    expect(response).toMatchObject(denied("UNAVAILABLE_HOST"));
    expect(JSON.stringify(response)).not.toContain(png);
    expect(driver.callTool).toHaveBeenLastCalledWith(
      "get_window_state",
      JSON.stringify({
        pid: target.pid,
        window_id: target.windowId,
        include_accessibility_tree: false,
        include_screenshot: true,
        max_dimension: 960,
      }),
    );
  });
});
