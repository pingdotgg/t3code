#!/usr/bin/env node
// Guards apps/web against duplicate capability libraries, multi-version dependency bloat,
// and server/Node-only or mobile-only packages leaking into the browser dependency graph.

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

export interface CapabilityBucket {
  readonly id: string;
  readonly label: string;
  readonly canonical: string;
  readonly packages: ReadonlyArray<string>;
}

export const CAPABILITY_BUCKETS: ReadonlyArray<CapabilityBucket> = [
  {
    id: "dnd",
    label: "Drag and drop",
    canonical: "@dnd-kit/core",
    packages: [
      "@dnd-kit/core",
      "react-beautiful-dnd",
      "@hello-pangea/dnd",
      "react-dnd",
      "sortablejs",
      "@atlaskit/pragmatic-drag-and-drop",
    ],
  },
  {
    id: "diff",
    label: "Diffing",
    canonical: "@pierre/diffs",
    packages: [
      "@pierre/diffs",
      "diff",
      "diff-match-patch",
      "fast-diff",
      "jsdiff",
      "react-diff-viewer",
      "react-diff-viewer-continued",
    ],
  },
  {
    id: "zip",
    label: "ZIP archives",
    canonical: "jszip",
    packages: ["jszip", "@zip.js/zip.js", "fflate", "adm-zip", "uzip", "pako"],
  },
  {
    id: "xml",
    label: "XML parsing",
    canonical: "fast-xml-parser",
    packages: ["fast-xml-parser", "saxes", "xml2js", "xml-js", "@xmldom/xmldom", "sax", "txml"],
  },
  {
    id: "markdown",
    label: "Markdown parsing",
    canonical: "pele",
    packages: [
      "pele",
      "marked",
      "markdown-it",
      "remark-parse",
      "micromark",
      "showdown",
      "react-markdown",
    ],
  },
  {
    id: "rich-text",
    label: "Rich text editor",
    canonical: "@tiptap/core",
    packages: ["@tiptap/core", "slate", "lexical", "quill", "draft-js"],
  },
  {
    id: "date",
    label: "Date utilities",
    canonical: "date-fns",
    packages: ["date-fns", "dayjs", "moment", "moment-timezone", "luxon"],
  },
  {
    id: "utility",
    label: "General JS utilities",
    canonical: "native JS/TS or Effect",
    packages: ["lodash", "lodash-es", "ramda", "underscore"],
  },
];

// Pre-existing stock direct duplicates in apps/web/package.json.
// Remove each bucket as duplicate packages are consolidated onto the canonical library.
export const BASELINE_DIRECT_CAPABILITY_ALLOWLIST: Readonly<Record<string, ReadonlyArray<string>>> =
  {
    diff: ["@pierre/diffs", "diff"],
    xml: ["fast-xml-parser", "saxes"],
  };

// Pre-existing stock transitive capability overlaps reachable from apps/web.
// Shrink each list as upstream preview/tooling dependencies converge.
export const BASELINE_REACHABLE_CAPABILITY_ALLOWLIST: Readonly<
  Record<string, ReadonlyArray<string>>
> = {
  diff: ["@pierre/diffs", "diff"],
  zip: ["@zip.js/zip.js", "fflate", "jszip", "pako"],
  xml: ["@xmldom/xmldom", "fast-xml-parser", "saxes"],
  markdown: ["micromark", "pele", "remark-parse"],
};

// Pre-existing stock packages resolved to multiple base versions in apps/web runtime graph.
// Map value is the baseline max version count; delete an entry once deduplicated to 1 version.
export const BASELINE_MULTI_VERSION_ALLOWLIST: Readonly<Record<string, number>> = {
  "@noble/hashes": 2,
  "@tanstack/react-store": 2,
  "@tanstack/store": 2,
  "@types/unist": 2,
  "ansi-styles": 2,
  commander: 4,
  debug: 2,
  diff: 2,
  "emoji-regex": 2,
  encodeurl: 2,
  entities: 2,
  "env-paths": 2,
  "flow-estree": 2,
  "flow-parser": 2,
  "hast-util-to-html": 2,
  "mimic-fn": 2,
  ms: 2,
  "on-finished": 2,
  parse5: 2,
  picomatch: 2,
  semver: 2,
  "source-map": 2,
  statuses: 2,
  "supports-color": 2,
  "type-fest": 2,
  undici: 2,
  ws: 2,
};

export const BANNED_WEB_DIRECT_PACKAGES: ReadonlyArray<{
  readonly match: string;
  readonly isPrefix?: boolean;
  readonly reason: string;
}> = [
  { match: "react-native", reason: "mobile-only runtime package" },
  { match: "react-native-", isPrefix: true, reason: "mobile-only runtime package" },
  { match: "expo", reason: "mobile-only runtime package" },
  { match: "expo-", isPrefix: true, reason: "mobile-only runtime package" },
  { match: "electron", reason: "desktop main-process binary; web bundle must stay browser-safe" },
  { match: "electron-builder", reason: "desktop packaging tool; never a web runtime dependency" },
  { match: "better-sqlite3", reason: "Node native addon; server-only" },
  { match: "onnxruntime-node", reason: "Node native addon; server-only" },
  { match: "ffi-rs", reason: "Node native FFI addon; server-only" },
  { match: "koffi", reason: "Node native FFI addon; server-only" },
  { match: "express", reason: "Node HTTP server framework; server-only" },
  { match: "fastify", reason: "Node HTTP server framework; server-only" },
  { match: "koa", reason: "Node HTTP server framework; server-only" },
  { match: "pg", reason: "Node PostgreSQL driver; server-only" },
  { match: "mysql2", reason: "Node MySQL driver; server-only" },
  { match: "ioredis", reason: "Node Redis client; server-only" },
  { match: "playwright", reason: "test automation browser runner; devDependency only" },
  { match: "playwright-core", reason: "test automation browser runner; devDependency only" },
  { match: "puppeteer", reason: "test automation browser runner; devDependency only" },
  { match: "sharp", reason: "Node native image processor; server-only" },
  { match: "esbuild", reason: "build bundler; devDependency only" },
  { match: "rollup", reason: "build bundler; devDependency only" },
  { match: "lodash", reason: "bloated general utility library; prefer native JS or Effect" },
  { match: "lodash-es", reason: "bloated general utility library; prefer native JS or Effect" },
  { match: "moment", reason: "superseded date library; use date-fns or Intl" },
  { match: "moment-timezone", reason: "superseded date library; use date-fns + @date-fns/tz" },
];

export interface ParsedLockfile {
  readonly importers: ReadonlyMap<
    string,
    {
      readonly dependencies: ReadonlyMap<string, string>;
      readonly devDependencies: ReadonlyMap<string, string>;
      readonly optionalDependencies: ReadonlyMap<string, string>;
    }
  >;
  readonly snapshots: ReadonlyMap<
    string,
    ReadonlyArray<{ readonly name: string; readonly version: string }>
  >;
}

const unquoteYamlScalar = (raw: string): string => {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
};

export const stripPeerSuffix = (version: string): string => {
  const parenIndex = version.indexOf("(");
  return parenIndex === -1 ? version : version.slice(0, parenIndex);
};

export function parsePnpmLockfile(lockfileText: string): ParsedLockfile {
  const docs = lockfileText.split(/^---$/mu);
  const mainDoc = docs.at(-1) ?? lockfileText;
  const lines = mainDoc.split(/\r?\n/u);

  const importers = new Map<
    string,
    {
      dependencies: Map<string, string>;
      devDependencies: Map<string, string>;
      optionalDependencies: Map<string, string>;
    }
  >();
  const snapshots = new Map<string, Array<{ name: string; version: string }>>();

  let section = "";
  let currentImporter = "";
  let currentDepType: "dependencies" | "devDependencies" | "optionalDependencies" | "" = "";
  let currentDepName = "";
  let currentSnap = "";
  let currentSnapDepType = "";

  for (const line of lines) {
    if (!line || line.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();
    if (indent === 0) {
      section = trimmed.replace(/:$/u, "");
      currentImporter = "";
      currentDepType = "";
      currentDepName = "";
      currentSnap = "";
      currentSnapDepType = "";
      continue;
    }

    if (section === "importers") {
      if (indent === 2 && trimmed.endsWith(":")) {
        currentImporter = unquoteYamlScalar(trimmed.slice(0, -1));
        importers.set(currentImporter, {
          dependencies: new Map(),
          devDependencies: new Map(),
          optionalDependencies: new Map(),
        });
        currentDepType = "";
        currentDepName = "";
      } else if (indent === 4 && trimmed.endsWith(":")) {
        const key = trimmed.slice(0, -1);
        currentDepType =
          key === "dependencies" || key === "devDependencies" || key === "optionalDependencies"
            ? key
            : "";
        currentDepName = "";
      } else if (indent === 6 && trimmed.endsWith(":") && currentImporter && currentDepType) {
        currentDepName = unquoteYamlScalar(trimmed.slice(0, -1));
      } else if (
        indent === 8 &&
        trimmed.startsWith("version:") &&
        currentImporter &&
        currentDepType &&
        currentDepName
      ) {
        const version = unquoteYamlScalar(trimmed.slice("version:".length));
        importers.get(currentImporter)?.[currentDepType].set(currentDepName, version);
      }
      continue;
    }

    if (section === "snapshots") {
      if (indent === 2 && trimmed.endsWith(":")) {
        currentSnap = unquoteYamlScalar(trimmed.slice(0, -1));
        snapshots.set(currentSnap, []);
        currentSnapDepType = "";
      } else if (indent === 4 && trimmed.endsWith(":")) {
        currentSnapDepType = trimmed.slice(0, -1);
      } else if (
        indent === 6 &&
        currentSnap &&
        (currentSnapDepType === "dependencies" || currentSnapDepType === "optionalDependencies")
      ) {
        const colonIdx = trimmed.indexOf(": ");
        if (colonIdx > 0) {
          const depName = unquoteYamlScalar(trimmed.slice(0, colonIdx));
          const depVer = unquoteYamlScalar(trimmed.slice(colonIdx + 2));
          snapshots.get(currentSnap)?.push({ name: depName, version: depVer });
        }
      }
    }
  }

  return { importers, snapshots };
}

const normalizePosixJoin = (baseDir: string, relative: string): string => {
  const parts = `${baseDir}/${relative}`.split("/");
  const out: Array<string> = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      out.pop();
    } else {
      out.push(part);
    }
  }
  return out.join("/");
};

export function collectReachableRuntimePackages(
  lockfile: ParsedLockfile,
  importerPath: string,
): ReadonlyMap<string, ReadonlyArray<string>> {
  const visitedWorkspaces = new Set<string>();
  const visitedSnapshots = new Set<string>();
  const versionsByPackage = new Map<string, Set<string>>();

  const visitSnapshot = (name: string, version: string) => {
    const key = `${name}@${version}`;
    if (visitedSnapshots.has(key)) return;
    visitedSnapshots.add(key);

    const base = stripPeerSuffix(version);
    const existing = versionsByPackage.get(name);
    if (existing) {
      existing.add(base);
    } else {
      versionsByPackage.set(name, new Set([base]));
    }

    const deps = lockfile.snapshots.get(key) ?? [];
    for (const dep of deps) {
      visitSnapshot(dep.name, dep.version);
    }
  };

  const visitImporter = (importerKey: string) => {
    if (visitedWorkspaces.has(importerKey)) return;
    visitedWorkspaces.add(importerKey);
    const importer = lockfile.importers.get(importerKey);
    if (!importer) return;
    for (const [name, version] of importer.dependencies.entries()) {
      if (version.startsWith("link:")) {
        visitImporter(normalizePosixJoin(importerKey, version.slice("link:".length)));
      } else {
        visitSnapshot(name, version);
      }
    }
  };

  visitImporter(importerPath);

  const sorted = new Map<string, ReadonlyArray<string>>();
  for (const [name, versions] of [...versionsByPackage.entries()].toSorted(([a], [b]) =>
    a.localeCompare(b),
  )) {
    sorted.set(name, [...versions].toSorted());
  }
  return sorted;
}

export interface DepHygieneViolation {
  readonly kind:
    | "banned-web-dep"
    | "duplicate-direct-capability"
    | "duplicate-reachable-capability"
    | "multi-version-package";
  readonly subject: string;
  readonly detail: string;
}

export interface DepHygieneBaselineNote {
  readonly kind:
    | "duplicate-direct-capability"
    | "duplicate-reachable-capability"
    | "multi-version-package";
  readonly subject: string;
  readonly detail: string;
}

export interface DepHygieneOptions {
  readonly directDependencies: ReadonlyArray<string>;
  readonly reachablePackages: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly directCapabilityAllowlist?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly reachableCapabilityAllowlist?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly multiVersionAllowlist?: Readonly<Record<string, number>>;
}

export interface DepHygieneReport {
  readonly directDependencyCount: number;
  readonly reachablePackageCount: number;
  readonly multiVersionCount: number;
  readonly violations: ReadonlyArray<DepHygieneViolation>;
  readonly baselineNotes: ReadonlyArray<DepHygieneBaselineNote>;
}

const matchesBannedPackage = (
  pkg: string,
  rule: { readonly match: string; readonly isPrefix?: boolean },
): boolean => (rule.isPrefix ? pkg.startsWith(rule.match) : pkg === rule.match);

export function analyzeDepHygiene(options: DepHygieneOptions): DepHygieneReport {
  const directSet = new Set(options.directDependencies);
  const directAllow = options.directCapabilityAllowlist ?? BASELINE_DIRECT_CAPABILITY_ALLOWLIST;
  const reachableAllow =
    options.reachableCapabilityAllowlist ?? BASELINE_REACHABLE_CAPABILITY_ALLOWLIST;
  const multiAllow = options.multiVersionAllowlist ?? BASELINE_MULTI_VERSION_ALLOWLIST;

  const violations: Array<DepHygieneViolation> = [];
  const baselineNotes: Array<DepHygieneBaselineNote> = [];

  for (const dep of [...directSet].toSorted()) {
    const banned = BANNED_WEB_DIRECT_PACKAGES.find((rule) => matchesBannedPackage(dep, rule));
    if (banned) {
      violations.push({
        kind: "banned-web-dep",
        subject: dep,
        detail: `Disallowed in apps/web dependencies (${banned.reason}).`,
      });
    }
  }

  for (const bucket of CAPABILITY_BUCKETS) {
    const directMatches = bucket.packages.filter((pkg) => directSet.has(pkg)).toSorted();
    if (directMatches.length > 1) {
      const allowed = new Set(directAllow[bucket.id] ?? []);
      const unexpected = directMatches.filter((pkg) => !allowed.has(pkg));
      if (unexpected.length > 0) {
        violations.push({
          kind: "duplicate-direct-capability",
          subject: bucket.id,
          detail: `${bucket.label} has multiple direct dependencies [${directMatches.join(", ")}] (unexpected: ${unexpected.join(", ")}). Canonical: ${bucket.canonical}.`,
        });
      } else {
        baselineNotes.push({
          kind: "duplicate-direct-capability",
          subject: bucket.id,
          detail: `Baseline allowlisted direct overlap [${directMatches.join(", ")}] — consolidate onto ${bucket.canonical}.`,
        });
      }
    }

    const reachableMatches = bucket.packages
      .filter((pkg) => options.reachablePackages.has(pkg))
      .toSorted();
    if (reachableMatches.length > 1) {
      const allowed = new Set(reachableAllow[bucket.id] ?? []);
      const unexpected = reachableMatches.filter((pkg) => !allowed.has(pkg));
      if (unexpected.length > 0) {
        violations.push({
          kind: "duplicate-reachable-capability",
          subject: bucket.id,
          detail: `${bucket.label} has multiple reachable runtime packages [${reachableMatches.join(", ")}] (unexpected: ${unexpected.join(", ")}). Canonical: ${bucket.canonical}.`,
        });
      } else {
        baselineNotes.push({
          kind: "duplicate-reachable-capability",
          subject: bucket.id,
          detail: `Baseline allowlisted reachable overlap [${reachableMatches.join(", ")}] — target: ${bucket.canonical}.`,
        });
      }
    }
  }

  let multiVersionCount = 0;
  for (const [pkg, versions] of [...options.reachablePackages.entries()].toSorted(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (versions.length <= 1) continue;
    multiVersionCount += 1;
    const baselineMax = multiAllow[pkg];
    if (baselineMax === undefined) {
      violations.push({
        kind: "multi-version-package",
        subject: pkg,
        detail: `Resolved to ${versions.length} versions [${versions.join(", ")}] in apps/web runtime graph (not in baseline allowlist).`,
      });
    } else if (versions.length > baselineMax) {
      violations.push({
        kind: "multi-version-package",
        subject: pkg,
        detail: `Resolved to ${versions.length} versions [${versions.join(", ")}], exceeding baseline cap of ${baselineMax}.`,
      });
    } else {
      baselineNotes.push({
        kind: "multi-version-package",
        subject: pkg,
        detail: `${versions.length}/${baselineMax} versions [${versions.join(", ")}]`,
      });
    }
  }

  return {
    directDependencyCount: directSet.size,
    reachablePackageCount: options.reachablePackages.size,
    multiVersionCount,
    violations,
    baselineNotes,
  };
}

export function formatDepHygieneReport(report: DepHygieneReport): string {
  const lines: Array<string> = [];
  lines.push("Dependency Hygiene Check (apps/web)");
  lines.push("===================================");
  lines.push(
    `Direct deps: ${report.directDependencyCount} | Reachable runtime packages: ${report.reachablePackageCount} | Multi-version packages: ${report.multiVersionCount}`,
  );

  if (report.baselineNotes.length > 0) {
    const capNotes = report.baselineNotes.filter((n) => n.kind !== "multi-version-package");
    const multiNotes = report.baselineNotes.filter((n) => n.kind === "multi-version-package");
    lines.push("");
    lines.push(
      `Baseline allowlisted items (${report.baselineNotes.length} total — shrink as cleanup PRs land):`,
    );
    for (const note of capNotes) {
      lines.push(`  [baseline:${note.kind}] ${note.subject}: ${note.detail}`);
    }
    if (multiNotes.length > 0) {
      lines.push(
        `  [baseline:multi-version-package] ${multiNotes.length} pre-existing packages within baseline caps`,
      );
    }
  }

  if (report.violations.length > 0) {
    lines.push("");
    lines.push(`FAIL — ${report.violations.length} new violation(s):`);
    for (const v of report.violations) {
      lines.push(`  [${v.kind}] ${v.subject}: ${v.detail}`);
    }
  } else {
    lines.push("");
    lines.push("PASS — 0 new dependency hygiene violations.");
  }

  return lines.join("\n");
}

const PackageJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  }),
);
const decodePackageJson = Schema.decodeUnknownEffect(PackageJsonSchema);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const runDepHygieneCheck = Effect.fn("depHygieneCheck")(function* (input: {
  readonly rootDir: string;
  readonly importer: string;
  readonly json: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lockfilePath = path.join(input.rootDir, "pnpm-lock.yaml");
  const pkgJsonPath = path.join(input.rootDir, input.importer, "package.json");

  const [lockText, pkgText] = yield* Effect.all([
    fs.readFileString(lockfilePath),
    fs.readFileString(pkgJsonPath),
  ]);

  const parsedPkg = yield* decodePackageJson(pkgText);
  const directDependencies = Object.keys(parsedPkg.dependencies ?? {});
  const lockfile = parsePnpmLockfile(lockText);
  const reachablePackages = collectReachableRuntimePackages(lockfile, input.importer);

  const report = analyzeDepHygiene({
    directDependencies,
    reachablePackages,
  });

  if (input.json) {
    yield* Console.log(yield* encodeJson(report));
  } else {
    yield* Console.log(formatDepHygieneReport(report));
  }

  if (report.violations.length > 0) {
    yield* Effect.sync(() => {
      process.exitCode = 1;
    });
  }
  return report;
});

const command = Command.make(
  "dep-hygiene-check",
  {
    root: Flag.String("root").pipe(
      Flag.withDescription("Repository root containing pnpm-lock.yaml."),
      Flag.optional,
    ),
    importer: Flag.String("importer").pipe(
      Flag.withDescription("Workspace importer path to check."),
      Flag.withDefault("apps/web"),
    ),
    json: Flag.Boolean("json").pipe(
      Flag.withDescription("Emit machine-readable JSON output."),
      Flag.withDefault(false),
    ),
  },
  Effect.fnUntraced(function* ({ root, importer, json }) {
    const path = yield* Path.Path;
    const defaultRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
    const rootDir = Option.isSome(root) ? path.resolve(root.value) : defaultRoot;
    yield* runDepHygieneCheck({ rootDir, importer, json });
  }),
).pipe(
  Command.withDescription(
    "Check apps/web dependencies for duplicate capabilities, multi-version bloat, and banned packages.",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
