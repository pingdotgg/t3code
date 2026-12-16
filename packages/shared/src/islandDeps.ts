// oxlint-disable effecttsgo/node-builtin-import -- Island provisioning copies package files before Effect services load.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

type PackedEntry = {
  readonly p: string;
  readonly t: "d" | "f";
  readonly m?: number;
  readonly o?: number;
  readonly s?: number;
};

const moduleArchiveName = (name: string) => `${encodeURIComponent(name)}.pack`;

const extractPackedModule = (archive: string, target: string) => {
  const payload = NodeZlib.zstdDecompressSync(NodeFS.readFileSync(archive));
  if (payload.subarray(0, 8).toString("utf8") !== "T3PACK01") {
    throw new Error(`Invalid island dependency archive: ${archive}`);
  }
  const manifestLength = payload.readUInt32LE(8);
  const entries = JSON.parse(
    payload.subarray(12, 12 + manifestLength).toString("utf8"),
  ) as PackedEntry[];
  const dataStart = 12 + manifestLength;
  for (const entry of entries) {
    if (entry.p.length === 0 || entry.p.startsWith("/") || entry.p.split("/").includes("..")) {
      throw new Error(`Unsafe path in island dependency archive: ${entry.p}`);
    }
    const output = NodePath.join(target, entry.p);
    if (entry.t === "d") {
      NodeFS.mkdirSync(output, { recursive: true });
      continue;
    }
    if (entry.o === undefined || entry.s === undefined) {
      throw new Error(`Invalid file entry in island dependency archive: ${entry.p}`);
    }
    NodeFS.mkdirSync(NodePath.dirname(output), { recursive: true });
    NodeFS.writeFileSync(
      output,
      payload.subarray(dataStart + entry.o, dataStart + entry.o + entry.s),
      {
        mode: entry.m ?? 0o644,
      },
    );
  }
};

const provisionIslandModuleInner = (name: string, seen: Set<string>): boolean => {
  if (seen.has(name)) return true;
  seen.add(name);
  const nodeModules = NodePath.resolve(import.meta.dirname, "..");
  const target = NodePath.join(nodeModules, name);
  const depsRoot = NodePath.join(NodePath.dirname(process.execPath), "island-deps");
  const modulesRoot = NodePath.join(depsRoot, "modules");
  const archive = NodePath.join(modulesRoot, moduleArchiveName(name));
  const packaged = NodePath.join(modulesRoot, name);
  const legacy = NodePath.join(depsRoot, name);
  const hasArchive = NodeFS.existsSync(archive);
  const source = NodeFS.existsSync(NodePath.join(packaged, "package.json")) ? packaged : legacy;
  if (!NodeFS.existsSync(NodePath.join(target, "package.json"))) {
    if (!hasArchive && !NodeFS.existsSync(NodePath.join(source, "package.json"))) return false;
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    const temporary = `${target}.provision-${NodeCrypto.randomUUID()}`;
    NodeFS.rmSync(temporary, { recursive: true, force: true });
    try {
      if (hasArchive) extractPackedModule(archive, temporary);
      else NodeFS.cpSync(source, temporary, { recursive: true });
    } catch (error) {
      // Every attempt uses a new name, so a partial copy would never be reclaimed.
      NodeFS.rmSync(temporary, { recursive: true, force: true });
      throw error;
    }
    try {
      NodeFS.renameSync(temporary, target);
    } catch (error) {
      if (!NodeFS.existsSync(NodePath.join(target, "package.json"))) {
        // A partial tree can only come from an older provisioning implementation. Move it
        // aside after the replacement is ready rather than deleting a complete tree another
        // process may have just published.
        const partial = `${target}.partial-${NodeCrypto.randomUUID()}`;
        try {
          if (NodeFS.existsSync(target)) NodeFS.renameSync(target, partial);
          NodeFS.renameSync(temporary, target);
          NodeFS.rmSync(partial, { recursive: true, force: true });
        } catch (replaceError) {
          NodeFS.rmSync(partial, { recursive: true, force: true });
          if (!NodeFS.existsSync(NodePath.join(target, "package.json"))) throw replaceError;
        }
      }
      NodeFS.rmSync(temporary, { recursive: true, force: true });
      if (!NodeFS.existsSync(NodePath.join(target, "package.json"))) throw error;
    }
  }
  try {
    const manifest = JSON.parse(
      NodeFS.readFileSync(NodePath.join(target, "package.json"), "utf8"),
    ) as {
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    for (const dependency of Object.keys({
      ...manifest.dependencies,
      ...manifest.optionalDependencies,
    })) {
      if (
        NodeFS.existsSync(NodePath.join(modulesRoot, moduleArchiveName(dependency))) ||
        NodeFS.existsSync(NodePath.join(modulesRoot, dependency, "package.json"))
      ) {
        provisionIslandModuleInner(dependency, seen);
      }
    }
  } catch {}
  return true;
};

/** Copies a dependency shipped beside a scriptc binary into its island extraction. */
export const provisionIslandModule = (name: string): boolean =>
  provisionIslandModuleInner(name, new Set());
