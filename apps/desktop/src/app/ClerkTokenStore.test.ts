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
});
