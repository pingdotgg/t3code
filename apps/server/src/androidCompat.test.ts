import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { patchAndroidHardlinkFallback, type RenameNoReplaceFn } from "./androidCompat.ts";

type PatchableFs = NonNullable<Parameters<typeof patchAndroidHardlinkFallback>[1]>;
type PathLike = Parameters<typeof NodeFS.link>[0];

const errnoError = (code: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`link ${code}`), { code, syscall: "link" });

// oxlint-disable-next-line t3code/no-global-process-runtime -- Host platform selects real Android libc renameat2 and guards POSIX mode assertions.
const hostPlatform = process.platform;

// On Android, omit the override so tests exercise real libc renameat2(RENAME_NOREPLACE).
// Elsewhere, linkSync + unlinkSync gives a kernel-atomic no-replace rename without libc FFI.
const testPatchOptions =
  hostPlatform === "android"
    ? undefined
    : {
        renameNoReplace: ((oldPath, newPath) => {
          NodeFS.linkSync(oldPath, newPath);
          NodeFS.unlinkSync(oldPath);
        }) satisfies RenameNoReplaceFn,
      };

function withTempDir<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-android-compat-"));
  const cleanup = () => {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  };
  try {
    const result = fn(dir);
    if (result instanceof Promise) {
      return result.finally(cleanup);
    }
    cleanup();
    return Promise.resolve(result);
  } catch (error) {
    cleanup();
    throw error;
  }
}

function createBlockedLinkFs(options: {
  readonly getLinkError: () => NodeJS.ErrnoException | null;
  readonly onCopyFile?: (
    method: "copyFile" | "copyFileSync" | "promises.copyFile",
    src: PathLike,
    dest: PathLike,
    mode: number | undefined,
  ) => void;
  readonly copyFileOverride?: PatchableFs["copyFile"];
  readonly copyFileSyncOverride?: PatchableFs["copyFileSync"];
  readonly promisesCopyFileOverride?: PatchableFs["promises"]["copyFile"];
}) {
  let linkCalls = 0;

  const fs: PatchableFs = {
    constants: { COPYFILE_EXCL: NodeFS.constants.COPYFILE_EXCL },
    link(_src, _dest, callback) {
      linkCalls += 1;
      callback(options.getLinkError());
    },
    linkSync() {
      linkCalls += 1;
      const err = options.getLinkError();
      if (err) throw err;
    },
    copyFile(src, dest, mode, callback) {
      options.onCopyFile?.("copyFile", src, dest, mode);
      if (options.copyFileOverride) {
        options.copyFileOverride(src, dest, mode, callback);
        return;
      }
      NodeFS.copyFile(src, dest, mode, callback);
    },
    copyFileSync(src, dest, mode) {
      options.onCopyFile?.("copyFileSync", src, dest, mode);
      if (options.copyFileSyncOverride) {
        options.copyFileSyncOverride(src, dest, mode);
        return;
      }
      NodeFS.copyFileSync(src, dest, mode);
    },
    lstatSync: (target) => NodeFS.lstatSync(target),
    unlinkSync: (target) => NodeFS.unlinkSync(target),
    promises: {
      async link() {
        linkCalls += 1;
        const err = options.getLinkError();
        if (err) throw err;
      },
      async copyFile(src, dest, mode) {
        options.onCopyFile?.("promises.copyFile", src, dest, mode);
        if (options.promisesCopyFileOverride) {
          return options.promisesCopyFileOverride(src, dest, mode);
        }
        return NodeFS.promises.copyFile(src, dest, mode);
      },
    },
  };

  return { fs, getLinkCalls: () => linkCalls };
}

describe("patchAndroidHardlinkFallback", () => {
  it("does nothing on non-android platforms", () => {
    const { fs } = createBlockedLinkFs({ getLinkError: () => errnoError("EACCES") });
    const originalLink = fs.link;
    const originalLinkSync = fs.linkSync;
    const originalPromisesLink = fs.promises.link;

    patchAndroidHardlinkFallback("linux", fs, testPatchOptions);
    patchAndroidHardlinkFallback("darwin", fs, testPatchOptions);

    expect(fs.link).toBe(originalLink);
    expect(fs.linkSync).toBe(originalLinkSync);
    expect(fs.promises.link).toBe(originalPromisesLink);
  });

  it("stages and atomically publishes on EACCES and EPERM while preserving EEXIST", async () => {
    await withTempDir(async (dir) => {
      let linkError: NodeJS.ErrnoException | null = errnoError("EACCES");
      const copyDests: Array<{ readonly method: string; readonly dest: string }> = [];
      const { fs } = createBlockedLinkFs({
        getLinkError: () => linkError,
        onCopyFile: (method, _src, dest) => {
          copyDests.push({ method, dest: String(dest) });
        },
      });

      patchAndroidHardlinkFallback("android", fs, testPatchOptions);

      const src = NodePath.join(dir, "source.bin");
      NodeFS.writeFileSync(src, "complete-payload", { mode: 0o600 });
      NodeFS.chmodSync(src, 0o600);

      const destCb = NodePath.join(dir, "cb.bin");
      const destSync = NodePath.join(dir, "sync.bin");
      const destPromise = NodePath.join(dir, "promise.bin");

      await new Promise<void>((resolve, reject) => {
        fs.link(src, destCb, (err) => (err ? reject(err) : resolve()));
      });
      fs.linkSync(src, destSync);
      await fs.promises.link(src, destPromise);

      linkError = errnoError("EPERM");
      const destEperm = NodePath.join(dir, "eperm.bin");
      await fs.promises.link(src, destEperm);

      for (const dest of [destCb, destSync, destPromise, destEperm]) {
        expect(NodeFS.readFileSync(dest, "utf8")).toBe("complete-payload");
        if (hostPlatform !== "win32") {
          expect(NodeFS.statSync(dest).mode & 0o777).toBe(0o600);
        }
      }

      // Copy targets must always be sibling staging files, never the final destination path.
      expect(copyDests).toHaveLength(4);
      for (const entry of copyDests) {
        expect(NodePath.dirname(entry.dest)).toBe(dir);
        expect([destCb, destSync, destPromise, destEperm]).not.toContain(entry.dest);
      }

      // Subsequent publishes to an existing destination must fail with EEXIST without replacing it.
      const replacement = NodePath.join(dir, "replacement.bin");
      NodeFS.writeFileSync(replacement, "replacement");
      await expect(fs.promises.link(replacement, destPromise)).rejects.toMatchObject({
        code: "EEXIST",
      });
      expect(() => fs.linkSync(replacement, destSync)).toThrow(/EEXIST/);
      expect(NodeFS.readFileSync(destPromise, "utf8")).toBe("complete-payload");
      expect(NodeFS.readFileSync(destSync, "utf8")).toBe("complete-payload");

      expect(NodeFS.readdirSync(dir).sort()).toEqual([
        "cb.bin",
        "eperm.bin",
        "promise.bin",
        "replacement.bin",
        "source.bin",
        "sync.bin",
      ]);
    });
  });

  it("never exposes or leaves a partial destination when copy fails mid-write", async () => {
    await withTempDir(async (dir) => {
      let failNextCopy = true;
      const { fs } = createBlockedLinkFs({
        getLinkError: () => errnoError("EACCES"),
        promisesCopyFileOverride: async (src, dest, mode) => {
          if (failNextCopy) {
            failNextCopy = false;
            NodeFS.writeFileSync(dest, "partial-");
            throw errnoError("ENOSPC");
          }
          await NodeFS.promises.copyFile(src, dest, mode);
        },
      });

      patchAndroidHardlinkFallback("android", fs, testPatchOptions);

      const src = NodePath.join(dir, "snapshot.sqlite");
      const dest = NodePath.join(dir, "statev2.sqlite");
      NodeFS.writeFileSync(src, "full-snapshot-bytes");

      await expect(fs.promises.link(src, dest)).rejects.toMatchObject({ code: "ENOSPC" });
      expect(NodeFS.existsSync(dest)).toBe(false);
      expect(NodeFS.readdirSync(dir)).toEqual(["snapshot.sqlite"]);

      await fs.promises.link(src, dest);
      expect(NodeFS.readFileSync(dest, "utf8")).toBe("full-snapshot-bytes");
      expect(NodeFS.readdirSync(dir).sort()).toEqual(["snapshot.sqlite", "statev2.sqlite"]);
    });
  });

  it("preserves no-replace semantics when an external writer publishes between check and rename", async () => {
    await withTempDir(async (dir) => {
      const src = NodePath.join(dir, "create.tmp");
      const destPromise = NodePath.join(dir, "secret-async.bin");
      const destSync = NodePath.join(dir, "secret-sync.bin");
      NodeFS.writeFileSync(src, "stale-create-secret");

      const publishExternal = (target: string, value: string) => {
        const externalTmp = `${target}.external.tmp`;
        NodeFS.writeFileSync(externalTmp, value);
        // Simulates a writer like ServerSecretStore.set publishing directly via rename.
        NodeFS.renameSync(externalTmp, target);
      };

      const { fs } = createBlockedLinkFs({
        getLinkError: () => errnoError("EACCES"),
        promisesCopyFileOverride: async (source, stagePath, mode) => {
          await NodeFS.promises.copyFile(source, stagePath, mode);
          publishExternal(destPromise, "authoritative-async-secret");
        },
        copyFileSyncOverride: (source, stagePath, mode) => {
          NodeFS.copyFileSync(source, stagePath, mode);
          publishExternal(destSync, "authoritative-sync-secret");
        },
      });

      patchAndroidHardlinkFallback("android", fs, testPatchOptions);

      await expect(fs.promises.link(src, destPromise)).rejects.toMatchObject({ code: "EEXIST" });
      expect(NodeFS.readFileSync(destPromise, "utf8")).toBe("authoritative-async-secret");

      expect(() => fs.linkSync(src, destSync)).toThrow(/EEXIST/);
      expect(NodeFS.readFileSync(destSync, "utf8")).toBe("authoritative-sync-secret");

      expect(NodeFS.readdirSync(dir).sort()).toEqual([
        "create.tmp",
        "secret-async.bin",
        "secret-sync.bin",
      ]);
    });
  });

  it("keeps destination hidden while copying and gives concurrent losers EEXIST only after complete publish", async () => {
    await withTempDir(async (dir) => {
      const srcA = NodePath.join(dir, "src-a");
      const srcB = NodePath.join(dir, "src-b");
      const dest = NodePath.join(dir, "host-id");
      NodeFS.writeFileSync(srcA, "winner-a\n");
      NodeFS.writeFileSync(srcB, "winner-b\n");

      let enteredCopyA!: () => void;
      const copyAStarted = new Promise<void>((resolve) => {
        enteredCopyA = resolve;
      });
      let resumeCopyA!: () => void;
      const copyAGate = new Promise<void>((resolve) => {
        resumeCopyA = resolve;
      });

      const { fs } = createBlockedLinkFs({
        getLinkError: () => errnoError("EACCES"),
        promisesCopyFileOverride: async (src, stagePath, mode) => {
          if (String(src) === srcA) {
            NodeFS.writeFileSync(stagePath, "partial-a");
            enteredCopyA();
            await copyAGate;
            NodeFS.writeFileSync(stagePath, "winner-a\n");
            return;
          }
          await NodeFS.promises.copyFile(src, stagePath, mode);
        },
      });

      patchAndroidHardlinkFallback("android", fs, testPatchOptions);

      const publishA = fs.promises.link(srcA, dest);
      await copyAStarted;

      expect(NodeFS.existsSync(dest)).toBe(false);

      await fs.promises.link(srcB, dest);
      expect(NodeFS.readFileSync(dest, "utf8")).toBe("winner-b\n");

      resumeCopyA();
      await expect(publishA).rejects.toMatchObject({ code: "EEXIST" });
      expect(NodeFS.readFileSync(dest, "utf8")).toBe("winner-b\n");
      expect(NodeFS.readdirSync(dir).sort()).toEqual(["host-id", "src-a", "src-b"]);
    });
  });

  it("fails closed with the original link error when atomic no-replace rename is unavailable", async () => {
    await withTempDir(async (dir) => {
      const error = errnoError("EACCES");
      let copyCalls = 0;
      const { fs } = createBlockedLinkFs({
        getLinkError: () => error,
        onCopyFile: () => {
          copyCalls += 1;
        },
      });

      patchAndroidHardlinkFallback("android", fs, { renameNoReplace: null });

      const src = NodePath.join(dir, "src");
      const dest = NodePath.join(dir, "dest");
      NodeFS.writeFileSync(src, "payload");

      expect(() => fs.linkSync(src, dest)).toThrow(error);
      await expect(fs.promises.link(src, dest)).rejects.toBe(error);
      expect(copyCalls).toBe(0);
      expect(NodeFS.existsSync(dest)).toBe(false);
    });
  });

  it("propagates non-SELinux errors without falling back to copyFile", async () => {
    const error = errnoError("EEXIST");
    let copyCalls = 0;
    const { fs } = createBlockedLinkFs({
      getLinkError: () => error,
      onCopyFile: () => {
        copyCalls += 1;
      },
    });

    patchAndroidHardlinkFallback("android", fs, testPatchOptions);

    const callbackErr = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
      fs.link("a", "b", resolve);
    });
    expect(callbackErr).toBe(error);
    expect(() => fs.linkSync("a", "b")).toThrow(error);
    await expect(fs.promises.link("a", "b")).rejects.toBe(error);
    expect(copyCalls).toBe(0);
  });

  it("is idempotent when called multiple times", () => {
    const { fs, getLinkCalls } = createBlockedLinkFs({ getLinkError: () => null });

    patchAndroidHardlinkFallback("android", fs, testPatchOptions);
    const patchedLinkSync = fs.linkSync;
    patchAndroidHardlinkFallback("android", fs, testPatchOptions);

    expect(fs.linkSync).toBe(patchedLinkSync);
    fs.linkSync("a", "b");
    expect(getLinkCalls()).toBe(1);
  });
});
