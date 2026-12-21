// oxlint-disable effecttsgo/node-builtin-import -- These tests assert real POSIX modes on a temporary directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { afterEach, vi } from "vite-plus/test";

import {
  ClerkTokenStorageTimeoutError,
  openClerkTokenStorage,
  type ClerkTokenStorage,
  type ClerkTokenStorageTimeoutInfo,
} from "./ClerkTokenStore.ts";

const modeOf = (path: string): number => NodeFS.statSync(path).mode & 0o777;

function writeLoose(path: string, contents: string): void {
  NodeFS.writeFileSync(path, contents, { mode: 0o666 });
  NodeFS.chmodSync(path, 0o666);
}

async function withStateDir(run: (stateDir: string) => Promise<void> | void): Promise<void> {
  const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-clerk-tokens-"));
  try {
    await run(stateDir);
  } finally {
    NodeFS.rmSync(stateDir, { recursive: true, force: true });
  }
}

const idleStorage = (): ClerkTokenStorage => ({
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: () => undefined,
});

describe("ClerkTokenStore", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  it("keeps clerk tokens at 0600 inside a 0700 directory", async () => {
    await withStateDir(async (stateDir) => {
      NodeFS.chmodSync(stateDir, 0o755);
      const directory = NodePath.join(stateDir, "clerk");
      const legacyPath = NodePath.join(stateDir, "clerk-tokens.json");
      const tokenPath = NodePath.join(directory, "clerk-tokens.json");
      NodeFS.mkdirSync(directory, { mode: 0o755 });
      NodeFS.chmodSync(directory, 0o755);
      writeLoose(legacyPath, '{"__clerk_client_jwt":"enc:existing"}\n');

      const opened: string[] = [];
      const storage = openClerkTokenStorage(stateDir, (cwd) => {
        opened.push(cwd);
        return {
          getItem: async () => {
            writeLoose(tokenPath, "from-get");
            return "from-get";
          },
          setItem: (_key, value) => {
            writeLoose(tokenPath, value);
          },
          removeItem: () => {
            NodeFS.rmSync(tokenPath, { force: true });
          },
        };
      });

      assert.deepEqual(opened, [directory]);
      assert.equal(modeOf(stateDir), 0o755);
      assert.equal(modeOf(directory), 0o700);
      assert.equal(modeOf(tokenPath), 0o600);
      assert.equal(NodeFS.existsSync(legacyPath), false);
      assert.equal(
        NodeFS.readFileSync(tokenPath, "utf8"),
        '{"__clerk_client_jwt":"enc:existing"}\n',
      );

      assert.equal(await storage.getItem("client"), "from-get");
      assert.equal(modeOf(tokenPath), 0o600);
      await storage.setItem("client", "from-set");
      assert.equal(modeOf(tokenPath), 0o600);
      assert.equal(NodeFS.readFileSync(tokenPath, "utf8"), "from-set");
      storage.removeItem("client");
      assert.equal(NodeFS.existsSync(tokenPath), false);

      writeLoose(tokenPath, "kept");
      writeLoose(legacyPath, "stale");
      NodeFS.chmodSync(directory, 0o755);
      openClerkTokenStorage(stateDir, () => idleStorage());
      assert.equal(modeOf(directory), 0o700);
      assert.equal(modeOf(tokenPath), 0o600);
      assert.equal(NodeFS.existsSync(legacyPath), false);
      assert.equal(NodeFS.readFileSync(tokenPath, "utf8"), "kept");
    });
  });

  it("resolves a relative state directory before opening storage", async () => {
    await withStateDir(async (stateDir) => {
      const relativeStateDir = NodePath.relative(process.cwd(), stateDir);
      const opened: string[] = [];
      openClerkTokenStorage(relativeStateDir, (directory) => {
        opened.push(directory);
        return idleStorage();
      });

      const directory = NodePath.join(stateDir, "clerk");
      assert.equal(NodePath.isAbsolute(relativeStateDir), false);
      assert.deepEqual(opened, [directory]);
      assert.equal(modeOf(directory), 0o700);
    });
  });

  it("migrates relative state paths from Electron userData, not the working directory", async () => {
    await withStateDir((stateDir) => {
      const relativeStateDir = NodePath.relative(process.cwd(), stateDir);
      const userData = NodePath.join(
        stateDir,
        "electron",
        ...relativeStateDir.split(NodePath.sep).map(() => "profile"),
      );
      const legacyStateDir = NodePath.join(userData, relativeStateDir);
      const legacyPath = NodePath.join(legacyStateDir, "clerk-tokens.json");
      NodeFS.mkdirSync(legacyStateDir, { recursive: true });
      writeLoose(legacyPath, "existing-session");
      const unrelatedPath = NodePath.join(stateDir, "clerk-tokens.json");
      writeLoose(unrelatedPath, "not-the-electron-session");

      openClerkTokenStorage(relativeStateDir, idleStorage, userData);

      const tokenPath = NodePath.join(stateDir, "clerk", "clerk-tokens.json");
      assert.equal(NodeFS.readFileSync(tokenPath, "utf8"), "existing-session");
      assert.equal(modeOf(tokenPath), 0o600);
      assert.equal(NodeFS.existsSync(legacyPath), false);
      assert.equal(NodeFS.readFileSync(unrelatedPath, "utf8"), "not-the-electron-session");
    });
  });

  it("does not follow a symlinked clerk directory or token file", async () => {
    await withStateDir(async (stateDir) => {
      const outsideDirectory = NodePath.join(stateDir, "outside-dir");
      NodeFS.mkdirSync(outsideDirectory, { mode: 0o755 });
      NodeFS.chmodSync(outsideDirectory, 0o755);
      NodeFS.symlinkSync(outsideDirectory, NodePath.join(stateDir, "clerk"));

      assert.throws(() => openClerkTokenStorage(stateDir, idleStorage), /must be a real directory/);
      assert.equal(modeOf(outsideDirectory), 0o755);
      NodeFS.unlinkSync(NodePath.join(stateDir, "clerk"));

      const outsideFile = NodePath.join(stateDir, "outside.json");
      NodeFS.writeFileSync(outsideFile, "secret", { mode: 0o644 });
      NodeFS.chmodSync(outsideFile, 0o644);
      NodeFS.symlinkSync(outsideFile, NodePath.join(stateDir, "clerk-tokens.json"));
      assert.throws(() => openClerkTokenStorage(stateDir, idleStorage), /must be a regular file/);
      assert.equal(modeOf(outsideFile), 0o644);
    });
  });

  it("times out hung async keychain storage reads/writes, reports them, and handles late settlement safely", async () => {
    vi.useFakeTimers();
    await withStateDir(async (stateDir) => {
      const tokenPath = NodePath.join(stateDir, "clerk", "clerk-tokens.json");
      const lateGet = Promise.withResolvers<string | null>();
      const lateSet = Promise.withResolvers<void>();
      const getWritten = Promise.withResolvers<void>();
      const timeouts: ClerkTokenStorageTimeoutInfo[] = [];

      const storage = openClerkTokenStorage(
        stateDir,
        () => ({
          getItem: async () => {
            const value = await lateGet.promise;
            writeLoose(tokenPath, "late-get");
            getWritten.resolve();
            return value;
          },
          setItem: async () => {
            await lateSet.promise;
          },
          removeItem: () => undefined,
        }),
        ".",
        {
          timeoutMs: 25,
          onTimeout: (info) => timeouts.push(info),
        },
      );

      const getPromise = Promise.resolve(storage.getItem("__clerk_client_jwt")).catch(
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(25);
      const getError = await getPromise;
      assert.instanceOf(getError, ClerkTokenStorageTimeoutError);
      assert.equal((getError as ClerkTokenStorageTimeoutError).operation, "getItem");
      assert.include((getError as Error).message, "Clerk token storage getItem");

      const setPromise = Promise.resolve(storage.setItem("__clerk_client_jwt", "secret")).catch(
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(25);
      const setError = await setPromise;
      assert.instanceOf(setError, ClerkTokenStorageTimeoutError);
      assert.equal((setError as ClerkTokenStorageTimeoutError).operation, "setItem");

      assert.deepEqual(timeouts, [
        { operation: "getItem", timeoutMs: 25 },
        { operation: "setItem", timeoutMs: 25 },
      ]);

      // Late resolution still tightens file permissions; late rejection does not escape unhandled.
      lateGet.resolve("late-token");
      lateSet.reject(new Error("keychain denied later"));
      await getWritten.promise;
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(modeOf(tokenPath), 0o600);
    });
  });

  it("waits for an in-flight Keychain authorization probe before starting the storage timeout", async () => {
    vi.useFakeTimers();
    await withStateDir(async (stateDir) => {
      const directory = NodePath.join(stateDir, "clerk");
      const tokenPath = NodePath.join(directory, "clerk-tokens.json");
      NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeLoose(tokenPath, '{"__clerk_client_jwt":"enc:ciphertext"}\n');

      const probe = Promise.withResolvers<boolean>();
      let pendingProbe: Promise<boolean> | null = probe.promise;
      const timeouts: ClerkTokenStorageTimeoutInfo[] = [];
      const getItemSpy = vi.fn(async () => "decrypted-jwt");
      const setItemSpy = vi.fn(async () => undefined);

      const storage = openClerkTokenStorage(
        stateDir,
        () => ({
          getItem: getItemSpy,
          setItem: setItemSpy,
          removeItem: () => undefined,
        }),
        ".",
        {
          timeoutMs: 25,
          onTimeout: (info) => timeouts.push(info),
          getPendingAvailabilityProbe: () => pendingProbe,
        },
      );

      const getPromise = Promise.resolve(storage.getItem("__clerk_client_jwt"));
      const setPromise = Promise.resolve(storage.setItem("__clerk_client_jwt", "fresh-jwt"));

      // Waiting 40 seconds on macOS Keychain after a Nightly update must not reject Clerk's initial load.
      await vi.advanceTimersByTimeAsync(40_000);
      assert.deepEqual(timeouts, []);
      assert.equal(getItemSpy.mock.calls.length, 0);
      assert.equal(setItemSpy.mock.calls.length, 0);

      pendingProbe = null;
      probe.resolve(true);

      assert.equal(await getPromise, "decrypted-jwt");
      await setPromise;
      assert.equal(getItemSpy.mock.calls.length, 1);
      assert.equal(setItemSpy.mock.calls.length, 1);
      assert.deepEqual(timeouts, []);
    });
  });

  it("still enforces the storage timeout if reading hangs after the Keychain probe settles", async () => {
    vi.useFakeTimers();
    await withStateDir(async (stateDir) => {
      const directory = NodePath.join(stateDir, "clerk");
      const tokenPath = NodePath.join(directory, "clerk-tokens.json");
      NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeLoose(tokenPath, '{"__clerk_client_jwt":"enc:ciphertext"}\n');

      const probe = Promise.withResolvers<boolean>();
      const timeouts: ClerkTokenStorageTimeoutInfo[] = [];

      const storage = openClerkTokenStorage(
        stateDir,
        () => ({
          getItem: () => new Promise<string | null>(() => {}),
          setItem: async () => undefined,
          removeItem: () => undefined,
        }),
        ".",
        {
          timeoutMs: 25,
          onTimeout: (info) => timeouts.push(info),
          getPendingAvailabilityProbe: () => probe.promise,
        },
      );

      const getPromise = Promise.resolve(storage.getItem("__clerk_client_jwt")).catch(
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(1_000);
      assert.deepEqual(timeouts, []);

      probe.resolve(true);
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(25);

      const error = await getPromise;
      assert.instanceOf(error, ClerkTokenStorageTimeoutError);
      assert.deepEqual(timeouts, [{ operation: "getItem", timeoutMs: 25 }]);
    });
  });

  it("returns null without re-prompting Keychain when the probe resolves unavailable for an encrypted token", async () => {
    await withStateDir(async (stateDir) => {
      const directory = NodePath.join(stateDir, "clerk");
      const tokenPath = NodePath.join(directory, "clerk-tokens.json");
      NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeLoose(tokenPath, '{"__clerk_client_jwt":"enc:ciphertext"}\n');

      const probe = Promise.withResolvers<boolean>();
      const getItemSpy = vi.fn(async () => "should-not-run");

      const storage = openClerkTokenStorage(
        stateDir,
        () => ({
          getItem: getItemSpy,
          setItem: async () => undefined,
          removeItem: () => undefined,
        }),
        ".",
        {
          getPendingAvailabilityProbe: () => probe.promise,
        },
      );

      const resultPromise = Promise.resolve(storage.getItem("__clerk_client_jwt"));
      probe.resolve(false);

      assert.isNull(await resultPromise);
      assert.equal(getItemSpy.mock.calls.length, 0);
      assert.equal(modeOf(tokenPath), 0o600);
    });
  });

  it("does not block or shadow in-session tokens or missing encrypted files during a Keychain probe", async () => {
    await withStateDir(async (stateDir) => {
      const directory = NodePath.join(stateDir, "clerk");
      const tokenPath = NodePath.join(directory, "clerk-tokens.json");
      NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });

      const hungProbe = new Promise<boolean>(() => {});
      let activeProbe: Promise<boolean> | null = hungProbe;
      const memory = new Map<string, string>();
      const storage = openClerkTokenStorage(
        stateDir,
        () => ({
          getItem: async (key) => memory.get(key) ?? null,
          setItem: async (key, value) => {
            memory.set(key, value);
          },
          removeItem: (key) => {
            memory.delete(key);
          },
        }),
        ".",
        {
          getPendingAvailabilityProbe: () => activeProbe,
        },
      );

      // No encrypted token on disk: getItem resolves immediately without waiting on Keychain.
      assert.isNull(await storage.getItem("__clerk_client_jwt"));

      // Simulate signing in while Keychain is unavailable (stored in memoryFallback while stale enc: stays on disk).
      writeLoose(tokenPath, '{"__clerk_client_jwt":"enc:stale-ciphertext"}\n');
      activeProbe = null;
      await storage.setItem("__clerk_client_jwt", "in-memory-jwt");

      // A later background Keychain retry must neither block getItem nor shadow the in-memory token.
      activeProbe = hungProbe;
      assert.equal(await storage.getItem("__clerk_client_jwt"), "in-memory-jwt");

      // A removeItem while an earlier setItem is in flight must not leave the key marked as in-session.
      const slowSet = Promise.withResolvers<void>();
      const slowStorage = openClerkTokenStorage(
        stateDir,
        () => ({
          getItem: async () => "from-disk",
          setItem: () => slowSet.promise,
          removeItem: () => undefined,
        }),
        ".",
        {
          getPendingAvailabilityProbe: () => activeProbe,
        },
      );
      activeProbe = null;
      const inFlightSet = Promise.resolve(slowStorage.setItem("__clerk_client_jwt", "stale"));
      slowStorage.removeItem("__clerk_client_jwt");
      slowSet.resolve();
      await inFlightSet;

      const laterProbe = Promise.withResolvers<boolean>();
      activeProbe = laterProbe.promise;
      const readAfterRemove = Promise.resolve(slowStorage.getItem("__clerk_client_jwt"));
      laterProbe.resolve(false);
      assert.isNull(await readAfterRemove);

      // Reject a symlinked token file instead of reading through it when checking for enc:.
      storage.removeItem("__clerk_client_jwt");
      const outsideFile = NodePath.join(stateDir, "outside.json");
      NodeFS.writeFileSync(outsideFile, '{"__clerk_client_jwt":"enc:secret"}\n', { mode: 0o600 });
      NodeFS.unlinkSync(tokenPath);
      NodeFS.symlinkSync(outsideFile, tokenPath);
      assert.throws(() => storage.getItem("__clerk_client_jwt"), /must be a regular file/);
    });
  });
});
