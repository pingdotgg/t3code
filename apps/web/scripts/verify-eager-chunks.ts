// oxlint-disable effecttsgo/node-builtin-import -- plain Node script CI runs against the built client.
// Fails when the app's startup chunk graph grows past a budget. Every page downloads these chunks
// before it renders, and Rolldown can silently scatter the main bundle into many of them.
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

// 20 on 2026-12-13; a stray import() once made it 30. Raise it only for a split you meant.
const maxEagerChunks = 24;

interface ManifestChunk {
  readonly file: string;
  readonly imports?: ReadonlyArray<string>;
}

const manifestPath = NodeURL.fileURLToPath(new URL("../dist/.vite/manifest.json", import.meta.url));
if (!NodeFS.existsSync(manifestPath)) {
  console.error(`No build manifest at ${manifestPath}. Run the web build first.`);
  process.exit(1);
}
const manifest: Record<string, ManifestChunk> = JSON.parse(
  NodeFS.readFileSync(manifestPath, "utf8"),
);

const eager = new Set<string>();
const pending = ["src/main.tsx"];
for (let key = pending.pop(); key !== undefined; key = pending.pop()) {
  if (eager.has(key)) continue;
  const chunk = manifest[key];
  if (chunk === undefined) {
    console.error(`The build manifest has no entry for ${key}.`);
    process.exit(1);
  }
  eager.add(key);
  pending.push(...(chunk.imports ?? []));
}

const files = [...eager].map((key) => manifest[key]!.file).toSorted();
console.log(`The app loads ${files.length} chunks at startup (budget ${maxEagerChunks}).`);
if (files.length > maxEagerChunks) {
  console.error(
    [
      `Over budget by ${files.length - maxEagerChunks}:`,
      ...files.map((file) => `  ${file}`),
      "",
      "A common cause is an import() in a module that a second entry (epub-preview.html) also",
      "bundles: Rolldown then moves the main bundle's modules into shared chunks. Compare these",
      "chunks with main's build and move the import() into code only the main app reaches.",
    ].join("\n"),
  );
  process.exit(1);
}
