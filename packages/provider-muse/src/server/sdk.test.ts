// oxlint-disable-next-line effecttsgo/node-builtin-import -- Mock native realpath to exercise macOS case correction on every platform.
import * as NodeFSP from "node:fs/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { spawnMspConnection, type MspHandshake, type SpawnedMspConnection } from "@muse-code/sdk";
import { it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, onTestFinished, vi } from "vite-plus/test";
import {
  createMuseSdkHost,
  createMuseSdkHostEffect,
  makeMuseEnvironment,
  museApprovalMode,
  museCanonicalPath,
  type MuseSdkHost,
} from "./sdk.ts";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

vi.mock("node:fs/promises", { spy: true });

vi.mock("@muse-code/sdk", () => ({ spawnMspConnection: vi.fn() }));

function pending<A>() {
  let resolve = (_value: A) => {};
  let reject = (_error: unknown) => {};
  const promise = new Promise<A>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function mockSpawn() {
  const startup = pending<SpawnedMspConnection>();
  const shutdown = pending<{ code: number; signal: null }>();
  const closing = pending<void>();
  const initializing = pending<void>();
  const initialize = vi.fn(() => {
    initializing.resolve();
    return startup.promise;
  });
  const close = vi.fn(() => {
    closing.resolve();
    return shutdown.promise;
  });
  const handshake = { initialize, close } as unknown as MspHandshake;
  vi.mocked(spawnMspConnection).mockReturnValue(handshake);
  const ready = {
    connection: {},
    initializeResult: { grantedCapabilities: [], schema: { version: 1 } },
    exited: shutdown.promise,
    fingerprintWarning: { warning: "additive optional" },
  } as unknown as SpawnedMspConnection;
  return { startup, shutdown, closing, initializing, initialize, close, ready };
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("Muse SDK host", () => {
  it.each(["META_API_KEY"])(
    "excludes %s without reading its value or mutating the supplied environment",
    (key) => {
      const source: NodeJS.ProcessEnv = { PATH: "/bin", MUSE_TEST: "yes" };
      const read = vi.fn(() => {
        throw new Error("The API override must not be read.");
      });
      Object.defineProperty(source, key, { enumerable: true, get: read });
      expect(makeMuseEnvironment(source)).toEqual({
        PATH: "/bin",
        MUSE_TEST: "yes",
        MUSE_NO_AUTO_UPDATE: "1",
      });
      expect(read).not.toHaveBeenCalled();
      expect(Object.keys(source)).toContain(key);
    },
  );

  it("selects full access explicitly and keeps other runtime modes sandboxed", async () => {
    for (const mode of ["approval-required", "auto-accept-edits", "auto", "full-access"] as const) {
      const fake = mockSpawn();
      const running = createMuseSdkHost({
        binaryPath: "/custom/muse",
        cwd: "/workspace",
        runtimeMode: mode,
        environment: { PATH: "/bin" },
      });
      expect(vi.mocked(spawnMspConnection).mock.lastCall?.[0]).toMatchObject({
        command: "/custom/muse",
        cwd: "/workspace",
        args:
          mode === "full-access"
            ? ["serve", "--trust-workspace", "--disable-sandbox"]
            : ["serve", "--trust-workspace"],
      });
      expect(museApprovalMode(mode)).toBe(mode === "full-access" ? "allowAll" : "promptUnmatched");
      fake.startup.resolve(fake.ready);
      const host = await running;
      fake.shutdown.resolve({ code: 0, signal: null });
      await host.close();
      await host.close();
      expect(fake.close).toHaveBeenCalledOnce();
    }
  });

  it.effect(
    "observes native host exit while the SDK still waits for a detached stdout holder",
    () =>
      Effect.promise(async () => {
        const sdk = await vi.importActual<typeof import("@muse-code/sdk")>("@muse-code/sdk");
        const processExited = pending<{ code: number | null; signal: NodeJS.Signals | null }>();
        const holderSource = `process.send("ready", () => {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      });`;
        const fixture = `
        const { spawn } = require("node:child_process");
        require("node:readline").createInterface({ input: process.stdin }).on("line", async line => {
          const frame = JSON.parse(line);
          if (!("id" in frame)) return;
          let result = { schema: { version: 1, fingerprint: "t3-native-fixture" }, grantedCapabilities: [] };
          if (frame.method === "fixture/exit") {
            const holder = spawn(process.execPath, ["-e", ${JSON.stringify(holderSource)}], {
              detached: true, stdio: ["ignore", 1, 2, "ipc"]
            });
            await new Promise(resolve => holder.once("message", resolve));
            result = { pid: holder.pid };
          }
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }) + "\\n",
            () => { if (frame.method === "fixture/exit") process.exit(7); });
        });
      `;
        let holderPid: number | undefined;
        let host: MuseSdkHost | undefined;
        const reap = () => {
          if (holderPid !== undefined) {
            try {
              process.kill(holderPid, "SIGKILL");
            } catch {
              /* Already reaped. */
            }
            holderPid = undefined;
          }
        };
        onTestFinished(async () => {
          reap();
          await host?.close();
        });
        try {
          host = await createMuseSdkHost(
            {
              binaryPath: process.execPath,
              launch: { command: process.execPath, args: ["-e", fixture] },
              onProcessExit: processExited.resolve,
            },
            sdk.spawnMspConnection,
          );
          let sdkExited = false;
          let connectionClosed = false;
          void host.exited.then(() => {
            sdkExited = true;
          });
          void host.connection.closed.then(() => {
            connectionClosed = true;
          });
          const response = await host.connection.request("fixture/exit", {});
          expect(response).toMatchObject({ pid: expect.any(Number) });
          holderPid = Number((response as { pid: number }).pid);
          expect(await processExited.promise).toEqual({ code: 7, signal: null });
          expect(sdkExited).toBe(false);
          expect(connectionClosed).toBe(false);
          reap();
          expect(await host.exited).toEqual({ code: 7, signal: null });
          await host.close();
          expect(connectionClosed).toBe(true);
        } finally {
          reap();
          await host?.close();
        }
      }),
  );
});

describe("Muse launch", () => {
  // The SDK spawns natively: libuv would wait on a hung mount under the cwd or PATH.
  it.effect("launches through env on Linux, which enters the cwd and searches PATH", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "linux") return;
      const launched = (options: Parameters<typeof createMuseSdkHostEffect>[0]) =>
        Effect.gen(function* () {
          const createHost = vi.fn(async (_options: unknown) => ({}) as MuseSdkHost);
          yield* createMuseSdkHostEffect(options, createHost);
          return createHost.mock.calls[0]?.[0];
        });
      const throughEnv = yield* launched({ binaryPath: "muse", cwd: "/work space" });
      expect(throughEnv).toMatchObject({
        launch: { command: "/usr/bin/env", args: ["-C", "/work space", "--", "muse"] },
      });
      expect(throughEnv).not.toHaveProperty("cwd");
      // env would read this path as an assignment.
      expect(yield* launched({ binaryPath: "/opt/a=b/muse", cwd: "/work" })).toMatchObject({
        launch: { command: "/opt/a=b/muse", args: [] },
        cwd: "/work",
      });
    }),
  );
});

describe("Muse workspace root", () => {
  it.effect("uses native canonical case", () =>
    Effect.gen(function* () {
      using _realpath = vi.spyOn(NodeFSP, "realpath").mockResolvedValue("/workspace/eevee");
      expect(yield* museCanonicalPath("/workspace/EEVEE")).toBe("/workspace/eevee");
    }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
  );

  it.effect("keeps a root it cannot resolve", () =>
    Effect.gen(function* () {
      expect(yield* museCanonicalPath("/workspace/repo")).toBe("/workspace/repo");
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  // FileSystem.realPath keeps the case it is given; Muse rejects a root whose case
  // differs from the disk's, even on case-insensitive APFS.
  it.effect("fixes the case of a macOS root natively", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "darwin") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const created = yield* fs.makeTempDirectoryScoped({ prefix: "MuseRoot-" });
      // Only a case-insensitive volume resolves the miscased path; skip on a case-sensitive one.
      if (!(yield* fs.exists(created.toUpperCase()))) return;
      const root = yield* museCanonicalPath(created.toUpperCase());
      expect(path.basename(root)).toBe(path.basename(created));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
