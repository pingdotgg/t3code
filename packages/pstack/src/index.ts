// oxlint-disable effecttsgo/node-builtin-import -- Pack inspection is synchronous and independent of the server runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { packFiles, readManifest } from "./files.ts";

export {
  parsePstackRoleDefinitions,
  type PstackRoleDefinition,
  type PstackDefaultSeat,
} from "./roles.ts";

export const PSTACK_SKILL_PREFIX = "pstack:";
export const PSTACK_LAYOUT_VERSION = 4;

/** Test fixtures are retained in source but are not needed to run the packaged skills. */
export const PSTACK_PACKAGED_PRUNED_DIR = "skills/statechart/scripts/test";

const isRuntimePackFile = (packPath: string) =>
  NodePath.posix.basename(packPath) !== ".gitignore" &&
  !packPath.startsWith(`${PSTACK_PACKAGED_PRUNED_DIR}/`);

export function pstackPackEntries(sourceRoot: string): ReadonlyArray<{
  readonly packPath: string;
  readonly sourcePath: string;
  readonly executable: boolean;
}> {
  const root = NodePath.resolve(sourceRoot);
  const manifest = readManifest(root);
  const content = NodePath.join(root, "content");
  const paths = packFiles(content).filter(isRuntimePackFile);
  const executables = new Set(manifest.executables.filter(isRuntimePackFile));
  const present = new Set(paths);
  for (const path of executables) {
    if (!present.has(path)) throw new Error(`Missing pstack executable: ${path}`);
  }
  if (present.has("pack.json")) throw new Error("content/pack.json is reserved for pack metadata");
  return [
    ...paths.map((packPath) => ({
      packPath,
      sourcePath: NodePath.join(content, packPath),
      executable: executables.has(packPath),
    })),
    {
      packPath: "pack.json",
      sourcePath: NodePath.join(root, "pack.json"),
      executable: false,
    },
  ];
}

export function pstackContentHash(
  sourceRoot: string,
  layoutVersion = PSTACK_LAYOUT_VERSION,
): string {
  const hash = NodeCrypto.createHash("sha256").update(`${layoutVersion}:`);
  for (const entry of pstackPackEntries(sourceRoot)) {
    const bytes = NodeFS.readFileSync(entry.sourcePath);
    hash.update(JSON.stringify([entry.packPath, entry.executable, bytes.length]));
    hash.update(bytes);
  }
  return hash.digest("hex").slice(0, 16);
}
