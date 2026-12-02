// @effect-diagnostics nodeBuiltinImport:off -- Verify the ASAR manifest and hash files through no-follow descriptors.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

export interface PackagedMacBackendLocation {
  readonly appPath: string;
  readonly resourcesPath: string;
}

export type BackendIntegrityResult =
  | { readonly ok: true; readonly checkedFiles: number }
  | { readonly ok: false; readonly reason: string; readonly failedPath?: string };

// Mirrors scripts/computerUseManifest.ts; never read a copy from the sidecar or app.asar.unpacked.
const manifestPath = "apps/desktop/dist-electron/backend-manifest.json";
const requiredPaths = ["runtime/node", "node-sidecar/apps/server/dist/bin.mjs"];
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isCleanPath = (path: string) =>
  !/[\\\u0000-\u001f\u007f]/u.test(path) &&
  path.split("/").every((part) => part !== "" && part !== "." && part !== "..");

export async function verifyPackagedMacBackendManifest({
  appPath,
  resourcesPath,
}: PackagedMacBackendLocation): Promise<BackendIntegrityResult> {
  if (appPath !== NodePath.join(resourcesPath, "app.asar")) {
    return { ok: false, reason: "The backend manifest is not in the packaged ASAR." };
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(await NodeFSP.readFile(NodePath.join(appPath, manifestPath), "utf8"));
  } catch {
    return { ok: false, reason: "The sealed backend manifest is missing or unreadable." };
  }
  if (!isObject(manifest) || manifest.version !== 1 || !isObject(manifest.entries)) {
    return { ok: false, reason: "The sealed backend manifest has an invalid schema." };
  }
  const entries = new Map<string, Buffer>();
  for (const [path, digest] of Object.entries(manifest.entries)) {
    if (!isCleanPath(path) || typeof digest !== "string" || !/^[0-9a-f]{64}$/u.test(digest)) {
      return { ok: false, reason: "The sealed backend manifest contains an invalid entry." };
    }
    entries.set(path, Buffer.from(digest, "hex"));
  }
  if (!requiredPaths.every((path) => entries.has(path))) {
    return { ok: false, reason: "The sealed backend manifest omits a required entry point." };
  }

  let resources: string;
  try {
    if (!(await NodeFSP.lstat(resourcesPath)).isDirectory()) throw new Error("Unsafe Resources");
    resources = await NodeFSP.realpath(resourcesPath);
  } catch {
    return { ok: false, reason: "The packaged Resources directory is missing or unsafe." };
  }
  // Darwin's O_NOFOLLOW_ANY (sys/fcntl.h) also rejects a symlink in a parent swapped after lstat.
  // oxlint-disable-next-line t3code/no-global-process-runtime -- This is the kernel handling fs.open, not the configured launch target.
  const noFollow = process.platform === "darwin" ? 0x20000000 : NodeFS.constants.O_NOFOLLOW;
  for (const [failedPath, digest] of entries) {
    try {
      const parts = failedPath.split("/");
      const file = NodePath.join(resources, failedPath);
      const readDirectories = async () => {
        let directory = resources;
        const directories = [];
        for (const part of ["", ...parts.slice(0, -1)]) {
          directory = NodePath.join(directory, part);
          const stat = await NodeFSP.lstat(directory, { bigint: true });
          if (!stat.isDirectory()) throw new Error("Unsafe directory");
          directories.push(stat);
        }
        return directories;
      };
      const directories = await readDirectories();
      // NONBLOCK also prevents an unexpected FIFO from hanging startup before fstat.
      await using handle = await NodeFSP.open(
        file,
        NodeFS.constants.O_RDONLY | noFollow | NodeFS.constants.O_NONBLOCK,
      );
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile()) throw new Error("Not a regular file");
      const hash = NodeCrypto.createHash("sha256");
      for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
      const current = await NodeFSP.lstat(file, { bigint: true });
      const currentDirectories = await readDirectories();
      if (
        !current.isFile() ||
        current.dev !== stat.dev ||
        current.ino !== stat.ino ||
        current.ctimeNs !== stat.ctimeNs ||
        directories.some(
          (before, i) =>
            before.dev !== currentDirectories[i]?.dev || before.ino !== currentDirectories[i]?.ino,
        )
      ) {
        throw new Error("Path changed during verification");
      }
      if (!NodeCrypto.timingSafeEqual(hash.digest(), digest)) {
        return {
          ok: false,
          reason: "A sealed backend file does not match its digest.",
          failedPath,
        };
      }
    } catch {
      return { ok: false, reason: "A sealed backend file is missing or unsafe.", failedPath };
    }
  }
  const remaining = new Set([...entries.keys()].filter((path) => path.startsWith("node-sidecar/")));
  let failedPath = "node-sidecar";
  const walk = async (relative: string) => {
    failedPath = relative;
    const path = NodePath.join(resources, relative);
    const before = await NodeFSP.lstat(path, { bigint: true });
    if (before.isDirectory()) {
      for (const name of await NodeFSP.readdir(path)) {
        const child = `${relative}/${name}`;
        failedPath = relative;
        if (!isCleanPath(child)) throw new Error("Invalid sidecar path");
        await walk(child);
      }
      failedPath = relative;
      const after = await NodeFSP.lstat(path, { bigint: true });
      if (before.ino !== after.ino || before.dev !== after.dev || before.ctimeNs !== after.ctimeNs)
        throw new Error("Directory changed during verification");
    } else if (!before.isFile() || !remaining.delete(relative)) {
      throw new Error("Unexpected sidecar entry");
    }
  };
  try {
    await walk("node-sidecar");
    const missing = remaining.values().next().value;
    if (missing !== undefined) {
      failedPath = missing;
      throw new Error("Missing sidecar file");
    }
  } catch {
    return {
      ok: false,
      reason: "The backend sidecar does not match the sealed file set.",
      failedPath,
    };
  }
  return { ok: true, checkedFiles: entries.size };
}
