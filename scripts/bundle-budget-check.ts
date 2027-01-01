#!/usr/bin/env node
// Guards apps/web/dist against initial boot JS/CSS regressions, chunk-count growth,
// duplicate or near-duplicate giant chunks, and banned eager runtime libraries.

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

export interface BundleBudgetLimits {
  readonly maxInitialJsRawBytes: number;
  readonly maxInitialJsGzipBytes: number;
  readonly maxInitialCssRawBytes: number;
  readonly maxInitialCssGzipBytes: number;
  readonly maxInitialJsChunkCount: number;
  readonly nearDuplicateMinBytes: number;
  readonly nearDuplicateSizeRatio: number;
}

// Current enforced ceilings set slightly above stock baseline so existing builds pass
// while any regression fails immediately. Ratchet these down toward POST_PERF_TARGET_BUDGETS.
export const STOCK_BUNDLE_BUDGETS: BundleBudgetLimits = {
  maxInitialJsRawBytes: 6_250_000,
  maxInitialJsGzipBytes: 2_100_000,
  maxInitialCssRawBytes: 660_000,
  maxInitialCssGzipBytes: 92_000,
  maxInitialJsChunkCount: 22,
  nearDuplicateMinBytes: 100_000,
  nearDuplicateSizeRatio: 0.9,
};

// Target budgets to ratchet STOCK_BUNDLE_BUDGETS toward as code-splitting and perf PRs land.
export const POST_PERF_TARGET_BUDGETS: Readonly<
  Pick<
    BundleBudgetLimits,
    | "maxInitialJsRawBytes"
    | "maxInitialJsGzipBytes"
    | "maxInitialCssRawBytes"
    | "maxInitialCssGzipBytes"
    | "maxInitialJsChunkCount"
  >
> = {
  maxInitialJsRawBytes: 2_500_000,
  maxInitialJsGzipBytes: 750_000,
  maxInitialCssRawBytes: 450_000,
  maxInitialCssGzipBytes: 65_000,
  maxInitialJsChunkCount: 12,
};

// Pre-existing stock main+worker duplicate giant JS stems (>= 100 kB, >= 90% size match).
// Remove entries as worker/main chunk sharing consolidates duplicate syntax grammars and helpers.
export const BASELINE_NEAR_DUPLICATE_STEMS: ReadonlySet<string> = new Set([
  "angular-ts",
  "blade",
  "cpp",
  "dist",
  "encryptedZip",
  "highlights",
  "javascript",
  "jsx",
  "php",
  "tsx",
  "typescript",
  "typst",
  "vue-vine",
  "wasm",
]);

export interface EagerMarkerSpec {
  readonly library: string;
  readonly markers: ReadonlyArray<string>;
}

export const BANNED_EAGER_MARKERS: ReadonlyArray<EagerMarkerSpec> = [
  { library: "pdfjs-dist", markers: ["pdfjsLib", "GlobalWorkerOptions"] },
  { library: "mermaid", markers: ["mermaidAPI", "mermaid-diagram"] },
  { library: "three", markers: ["WebGLRenderer", "THREE.REVISION"] },
  { library: "sql.js", markers: ["initSqlJs", "sql-wasm.wasm"] },
  { library: "emojibase-data", markers: ["emojibase-data"] },
  { library: "cytoscape", markers: ["cytoscape.js"] },
  {
    library: "@betteroffice/*",
    markers: ["@betteroffice/docx", "@betteroffice/pptx", "@betteroffice/xlsx"],
  },
  { library: "speech-rule-engine", markers: ["speech-rule-engine"] },
  { library: "katex", markers: ["katex.renderToString", "katex-mathml"] },
];

export interface MeasuredChunk {
  readonly file: string;
  readonly rawBytes: number;
  readonly gzipBytes: number;
}

export interface BundleViolation {
  readonly kind:
    | "initial-js-raw"
    | "initial-js-gzip"
    | "initial-css-raw"
    | "initial-css-gzip"
    | "initial-js-chunks"
    | "duplicate-asset-hash"
    | "near-duplicate-giant-chunk"
    | "banned-eager-marker";
  readonly detail: string;
}

export interface BundleBudgetReport {
  readonly distDir: string;
  readonly initialJsChunks: ReadonlyArray<MeasuredChunk>;
  readonly initialCssChunks: ReadonlyArray<MeasuredChunk>;
  readonly initialJsRawBytes: number;
  readonly initialJsGzipBytes: number;
  readonly initialCssRawBytes: number;
  readonly initialCssGzipBytes: number;
  readonly totalAssetCount: number;
  readonly duplicateHashGroups: ReadonlyArray<ReadonlyArray<string>>;
  readonly baselineNearDuplicateStems: ReadonlyArray<string>;
  readonly violations: ReadonlyArray<BundleViolation>;
  readonly budgets: BundleBudgetLimits;
}

const ManifestEntrySchema = Schema.Struct({
  file: Schema.String,
  imports: Schema.optional(Schema.Array(Schema.String)),
  dynamicImports: Schema.optional(Schema.Array(Schema.String)),
  css: Schema.optional(Schema.Array(Schema.String)),
});
const ManifestSchema = Schema.fromJsonString(Schema.Record(Schema.String, ManifestEntrySchema));
const decodeManifest = Schema.decodeUnknownEffect(ManifestSchema);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const normalizeAssetRef = (href: string): string => href.replace(/^\.?\//u, "");

export function extractHtmlAssets(html: string): {
  readonly jsFiles: ReadonlyArray<string>;
  readonly cssFiles: ReadonlyArray<string>;
} {
  const js = new Set<string>();
  const css = new Set<string>();

  for (const match of html.matchAll(/<script[^>]+src=["']([^"']+)["']/giu)) {
    const src = match[1];
    if (src && !src.startsWith("http://") && !src.startsWith("https://")) {
      js.add(normalizeAssetRef(src));
    }
  }
  for (const match of html.matchAll(/<link[^>]+>/giu)) {
    const tag = match[0];
    const rel = /rel=["']([^"']+)["']/iu.exec(tag)?.[1]?.toLowerCase();
    const href = /href=["']([^"']+)["']/iu.exec(tag)?.[1];
    if (!href || href.startsWith("http://") || href.startsWith("https://")) continue;
    if (rel === "modulepreload") {
      js.add(normalizeAssetRef(href));
    } else if (rel === "stylesheet") {
      css.add(normalizeAssetRef(href));
    }
  }

  return { jsFiles: [...js], cssFiles: [...css] };
}

export function normalizeChunkStem(filename: string): string {
  return filename.replace(/(?:-[A-Za-z0-9_-]{8})+\.js$/u, "");
}

const gzipByteLength = (bytes: Uint8Array<ArrayBuffer>): Effect.Effect<number> =>
  Effect.promise(async () => {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
    const reader = stream.getReader();
    let total = 0;
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      total += chunk.value.byteLength;
    }
    return total;
  });

const formatKb = (bytes: number): string => `${(bytes / 1024).toFixed(1)} kB`;

export const inspectBundleDist = Effect.fn("bundleBudgetCheck.inspect")(function* (input: {
  readonly distDir: string;
  readonly budgets?: BundleBudgetLimits;
  readonly baselineNearDuplicateStems?: ReadonlySet<string>;
  readonly bannedEagerMarkers?: ReadonlyArray<EagerMarkerSpec>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;

  const budgets = input.budgets ?? STOCK_BUNDLE_BUDGETS;
  const baselineStems = input.baselineNearDuplicateStems ?? BASELINE_NEAR_DUPLICATE_STEMS;
  const eagerMarkers = input.bannedEagerMarkers ?? BANNED_EAGER_MARKERS;

  const html = yield* fs.readFileString(path.join(input.distDir, "index.html"));
  const htmlAssets = extractHtmlAssets(html);

  const initialJsSet = new Set<string>(htmlAssets.jsFiles);
  const initialCssSet = new Set<string>(htmlAssets.cssFiles);

  // When Vite emits .vite/manifest.json, also walk index.html's immediate boot dynamicImport
  // (e.g. src/main.tsx) and its static import graph so thin bootstrap wrappers cannot hide boot size.
  const manifestPath = path.join(input.distDir, ".vite", "manifest.json");
  if (yield* fs.exists(manifestPath)) {
    const manifestText = yield* fs.readFileString(manifestPath);
    const manifest = yield* decodeManifest(manifestText);
    const indexEntry = manifest["index.html"];
    if (indexEntry) {
      const visited = new Set<string>();
      const queue: Array<string> = ["index.html", ...(indexEntry.dynamicImports ?? [])];
      while (queue.length > 0) {
        const key = queue.shift();
        if (!key || visited.has(key)) continue;
        const entry = manifest[key];
        if (!entry) continue;
        visited.add(key);
        if (entry.file.endsWith(".js")) initialJsSet.add(entry.file);
        for (const cssFile of entry.css ?? []) initialCssSet.add(cssFile);
        for (const staticImport of entry.imports ?? []) queue.push(staticImport);
      }
    }
  }

  const measureFile = Effect.fn("bundleBudgetCheck.measureFile")(function* (relFile: string) {
    const fullPath = path.join(input.distDir, relFile);
    const raw = yield* fs.readFile(fullPath);
    const copy = new Uint8Array(new ArrayBuffer(raw.byteLength));
    copy.set(raw);
    const gzipBytes = yield* gzipByteLength(copy);
    return {
      file: relFile,
      rawBytes: raw.byteLength,
      gzipBytes,
      text: relFile.endsWith(".js") ? new TextDecoder().decode(raw) : "",
    };
  });

  const measuredJsWithText = yield* Effect.forEach([...initialJsSet], measureFile, {
    concurrency: 16,
  });
  const measuredCss = yield* Effect.forEach([...initialCssSet], measureFile, {
    concurrency: 16,
  });

  const initialJsChunks: Array<MeasuredChunk> = measuredJsWithText
    .map(({ file, rawBytes, gzipBytes }) => ({ file, rawBytes, gzipBytes }))
    .toSorted((a, b) => b.rawBytes - a.rawBytes);
  const initialCssChunks: Array<MeasuredChunk> = measuredCss
    .map(({ file, rawBytes, gzipBytes }) => ({ file, rawBytes, gzipBytes }))
    .toSorted((a, b) => b.rawBytes - a.rawBytes);

  const initialJsRawBytes = initialJsChunks.reduce((sum, c) => sum + c.rawBytes, 0);
  const initialJsGzipBytes = initialJsChunks.reduce((sum, c) => sum + c.gzipBytes, 0);
  const initialCssRawBytes = initialCssChunks.reduce((sum, c) => sum + c.rawBytes, 0);
  const initialCssGzipBytes = initialCssChunks.reduce((sum, c) => sum + c.gzipBytes, 0);

  const violations: Array<BundleViolation> = [];

  if (initialJsRawBytes > budgets.maxInitialJsRawBytes) {
    violations.push({
      kind: "initial-js-raw",
      detail: `Initial boot JS raw size ${formatKb(initialJsRawBytes)} exceeds budget ${formatKb(budgets.maxInitialJsRawBytes)}.`,
    });
  }
  if (initialJsGzipBytes > budgets.maxInitialJsGzipBytes) {
    violations.push({
      kind: "initial-js-gzip",
      detail: `Initial boot JS gzip size ${formatKb(initialJsGzipBytes)} exceeds budget ${formatKb(budgets.maxInitialJsGzipBytes)}.`,
    });
  }
  if (initialCssRawBytes > budgets.maxInitialCssRawBytes) {
    violations.push({
      kind: "initial-css-raw",
      detail: `Initial boot CSS raw size ${formatKb(initialCssRawBytes)} exceeds budget ${formatKb(budgets.maxInitialCssRawBytes)}.`,
    });
  }
  if (initialCssGzipBytes > budgets.maxInitialCssGzipBytes) {
    violations.push({
      kind: "initial-css-gzip",
      detail: `Initial boot CSS gzip size ${formatKb(initialCssGzipBytes)} exceeds budget ${formatKb(budgets.maxInitialCssGzipBytes)}.`,
    });
  }
  if (initialJsChunks.length > budgets.maxInitialJsChunkCount) {
    violations.push({
      kind: "initial-js-chunks",
      detail: `Initial boot JS chunk count ${initialJsChunks.length} exceeds budget ${budgets.maxInitialJsChunkCount}.`,
    });
  }

  for (const chunk of measuredJsWithText) {
    for (const spec of eagerMarkers) {
      for (const marker of spec.markers) {
        if (chunk.text.includes(marker)) {
          violations.push({
            kind: "banned-eager-marker",
            detail: `Banned eager library "${spec.library}" marker "${marker}" found in initial boot chunk ${chunk.file}.`,
          });
        }
      }
    }
  }

  const assetsDir = path.join(input.distDir, "assets");
  const duplicateHashGroups: Array<ReadonlyArray<string>> = [];
  const baselineNearDuplicateStems: Array<string> = [];
  let totalAssetCount = 0;

  if (yield* fs.exists(assetsDir)) {
    const entries = yield* fs.readDirectory(assetsDir);
    const assetNames = entries.filter((name) => name.endsWith(".js") || name.endsWith(".css"));
    totalAssetCount = assetNames.length;

    const hashedAssets = yield* Effect.forEach(
      assetNames,
      (name) =>
        Effect.gen(function* () {
          const bytes = yield* fs.readFile(path.join(assetsDir, name));
          const hash = yield* digest.digestHex(Digest.sha256, bytes);
          return { name, size: bytes.byteLength, hash };
        }),
      { concurrency: 32 },
    );

    const byHash = new Map<string, Array<string>>();
    for (const asset of hashedAssets) {
      const group = byHash.get(asset.hash);
      if (group) group.push(asset.name);
      else byHash.set(asset.hash, [asset.name]);
    }
    for (const group of byHash.values()) {
      if (group.length > 1) {
        const sortedGroup = group.toSorted();
        duplicateHashGroups.push(sortedGroup);
        violations.push({
          kind: "duplicate-asset-hash",
          detail: `Exact duplicate asset content emitted: [${sortedGroup.join(", ")}].`,
        });
      }
    }

    const giantJsByStem = new Map<string, Array<{ name: string; size: number }>>();
    for (const asset of hashedAssets) {
      if (!asset.name.endsWith(".js") || asset.size < budgets.nearDuplicateMinBytes) continue;
      const stem = normalizeChunkStem(asset.name);
      const list = giantJsByStem.get(stem);
      if (list) list.push({ name: asset.name, size: asset.size });
      else giantJsByStem.set(stem, [{ name: asset.name, size: asset.size }]);
    }

    for (const [stem, group] of [...giantJsByStem.entries()].toSorted(([a], [b]) =>
      a.localeCompare(b),
    )) {
      if (group.length < 2) continue;
      const sorted = group.toSorted((a, b) => b.size - a.size);
      const largest = sorted[0];
      const second = sorted[1];
      if (!largest || !second) continue;
      const ratio = second.size / largest.size;
      if (ratio < budgets.nearDuplicateSizeRatio) continue;

      if (baselineStems.has(stem)) {
        baselineNearDuplicateStems.push(stem);
      } else {
        violations.push({
          kind: "near-duplicate-giant-chunk",
          detail: `Near-duplicate giant JS chunks for stem "${stem}": ${sorted.map((c) => `${c.name} (${formatKb(c.size)})`).join(", ")}.`,
        });
      }
    }
  }

  return {
    distDir: input.distDir,
    initialJsChunks,
    initialCssChunks,
    initialJsRawBytes,
    initialJsGzipBytes,
    initialCssRawBytes,
    initialCssGzipBytes,
    totalAssetCount,
    duplicateHashGroups,
    baselineNearDuplicateStems,
    violations,
    budgets,
  } satisfies BundleBudgetReport;
});

export function formatBundleBudgetReport(report: BundleBudgetReport): string {
  const lines: Array<string> = [];
  lines.push("Web Bundle Budget Check");
  lines.push("=======================");
  lines.push(
    `Initial boot JS : ${formatKb(report.initialJsRawBytes)} raw (budget ${formatKb(report.budgets.maxInitialJsRawBytes)}, target ${formatKb(POST_PERF_TARGET_BUDGETS.maxInitialJsRawBytes)}) | ${formatKb(report.initialJsGzipBytes)} gzip (budget ${formatKb(report.budgets.maxInitialJsGzipBytes)}, target ${formatKb(POST_PERF_TARGET_BUDGETS.maxInitialJsGzipBytes)})`,
  );
  lines.push(
    `Initial boot CSS: ${formatKb(report.initialCssRawBytes)} raw (budget ${formatKb(report.budgets.maxInitialCssRawBytes)}, target ${formatKb(POST_PERF_TARGET_BUDGETS.maxInitialCssRawBytes)}) | ${formatKb(report.initialCssGzipBytes)} gzip (budget ${formatKb(report.budgets.maxInitialCssGzipBytes)}, target ${formatKb(POST_PERF_TARGET_BUDGETS.maxInitialCssGzipBytes)})`,
  );
  lines.push(
    `Initial JS chunks: ${report.initialJsChunks.length} (budget ${report.budgets.maxInitialJsChunkCount}, target ${POST_PERF_TARGET_BUDGETS.maxInitialJsChunkCount}) | Total dist js/css assets: ${report.totalAssetCount}`,
  );

  if (report.initialJsChunks.length > 0) {
    lines.push("");
    lines.push("Largest initial boot JS chunks:");
    for (const chunk of report.initialJsChunks.slice(0, 8)) {
      lines.push(
        `  ${chunk.file}: ${formatKb(chunk.rawBytes)} raw | ${formatKb(chunk.gzipBytes)} gzip`,
      );
    }
  }

  if (report.baselineNearDuplicateStems.length > 0) {
    lines.push("");
    lines.push(
      `Baseline allowlisted near-duplicate giant stems (${report.baselineNearDuplicateStems.length}): ${report.baselineNearDuplicateStems.join(", ")}`,
    );
  }

  if (report.violations.length > 0) {
    lines.push("");
    lines.push(`FAIL — ${report.violations.length} bundle budget violation(s):`);
    for (const v of report.violations) {
      lines.push(`  [${v.kind}] ${v.detail}`);
    }
  } else {
    lines.push("");
    lines.push("PASS — all bundle budgets, duplicate checks, and eager-marker guards passed.");
  }

  return lines.join("\n");
}

const command = Command.make(
  "bundle-budget-check",
  {
    dist: Flag.String("dist").pipe(
      Flag.withDescription("Path to built web dist directory."),
      Flag.optional,
    ),
    json: Flag.Boolean("json").pipe(
      Flag.withDescription("Emit machine-readable JSON output."),
      Flag.withDefault(false),
    ),
  },
  Effect.fnUntraced(function* ({ dist, json }) {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const defaultRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
    const distDir = Option.isSome(dist)
      ? path.resolve(dist.value)
      : path.join(defaultRoot, "apps/web/dist");

    if (!(yield* fs.exists(path.join(distDir, "index.html")))) {
      yield* Console.error(
        `Missing ${path.join(distDir, "index.html")}. Run 'pnpm --filter @t3tools/web build' first.`,
      );
      yield* Effect.sync(() => {
        process.exitCode = 1;
      });
      return;
    }

    const report = yield* inspectBundleDist({ distDir });
    if (json) {
      yield* Console.log(yield* encodeJson(report));
    } else {
      yield* Console.log(formatBundleBudgetReport(report));
    }

    if (report.violations.length > 0) {
      yield* Effect.sync(() => {
        process.exitCode = 1;
      });
    }
  }),
).pipe(
  Command.withDescription(
    "Verify apps/web/dist stays within initial boot size, chunk count, duplicate-chunk, and eager-import guards.",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    NodeRuntime.runMain,
  );
}
