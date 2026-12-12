// oxlint-disable effecttsgo/node-builtin-import -- Pack inspection is synchronous and independent of the server runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";

const ignoredNames = new Set(["node_modules", ".git", ".DS_Store"]);

export function packFiles(root: string): ReadonlyArray<string> {
  return NodeFS.readdirSync(root, { withFileTypes: true })
    .filter((entry) => !ignoredNames.has(entry.name) && !entry.name.endsWith(".log"))
    .flatMap((entry) => {
      if (entry.isDirectory()) {
        return packFiles(NodePath.join(root, entry.name)).map((path) => `${entry.name}/${path}`);
      }
      if (!entry.isFile()) throw new Error(`Pack content must be a regular file: ${entry.name}`);
      return [entry.name];
    })
    .sort();
}

const PackManifest = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  version: Schema.NonEmptyString,
  executables: Schema.Array(Schema.NonEmptyString),
});

const decodeManifest = Schema.decodeUnknownSync(Schema.fromJsonString(PackManifest), {
  onExcessProperty: "error",
});

export function readManifest(sourceRoot: string) {
  const manifest = decodeManifest(
    NodeFS.readFileSync(NodePath.join(sourceRoot, "pack.json"), "utf8"),
  );
  const seen = new Set<string>();
  for (const path of manifest.executables) {
    if (
      path.includes("\\") ||
      path.includes(":") ||
      path.includes("\0") ||
      path.split("/").some((part) => !part || part === "." || part === "..") ||
      seen.has(path)
    ) {
      throw new Error(`Invalid or duplicate executable path in pack.json: ${path}`);
    }
    seen.add(path);
  }
  return manifest;
}
