#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- One-shot repo maintenance script; synchronous Node APIs keep it fast and self-contained.
// Synchronizes user-facing "T3 Code" / "Electron" display strings to "mncode" and migrates
// all gt-i18n locale catalogs across apps/{web,mobile,desktop} after merging upstream/main.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

type Replacement = readonly [from: string, to: string];
type Catalog = Record<string, unknown>;

interface GtConfig {
  readonly defaultLocale: string;
  readonly locales: ReadonlyArray<string>;
  readonly files: {
    readonly gt: {
      readonly output: string;
    };
  };
}

const SOURCE_ROOTS = [
  "apps/desktop/src",
  "apps/server/src",
  "apps/web/src",
  "apps/mobile/src",
  "apps/mobile-nitro/src",
  "packages/client-runtime/src",
  "packages/contracts/src",
  "packages/shared/src",
] as const;

const EXTRA_FILES = [
  "apps/mobile/app.config.ts",
  "apps/desktop/resources/dmg/dmg-background-latest.svg",
  "apps/desktop/resources/dmg/dmg-background-nightly.svg",
  "apps/desktop/resources/linux/app.mncode.desktop.metainfo.xml",
] as const;

const SKIP_DIRS = new Set(["translations", "node_modules", "dist", "dist-electron"]);
const SKIP_FILES = new Set([
  "DesktopUserData.ts",
  "DesktopCliShim.ts",
  "DesktopCliCommand.ts",
  "wslCliCommand.ts",
  "DesktopLegacyLinuxEntries.ts",
  "productIdentity.ts",
]);
const ALLOWED_EXTENSIONS = new Set([".ts", ".tsx", ".css", ".svg", ".xml"]);

const SOURCE_REPLACEMENTS: ReadonlyArray<Replacement> = [
  ["T3 Connect", "OpenConnect"],
  ["T3 Code", "mncode"],
  ["T3 Account", "mncode Account"],
  ["T3 account", "mncode account"],
  ["T3 home", "mncode home"],
  ["T3 server", "mncode server"],
  ["T3 Server", "mncode Server"],
  ["T3 desktop", "mncode desktop"],
  ["T3 thread", "mncode thread"],
  ["T3 tool", "mncode tool"],
  ["T3 team", "mncode team"],
  ["T3 system", "mncode system"],
  ['msg("Electron main")', 'msg("mncode desktop main")'],
  ['msg("Electron utility")', 'msg("mncode desktop utility")'],
  ['msg("T3 process")', 'msg("mncode process")'],
  ['gt("Electron main process")', 'gt("mncode desktop main process")'],
  ["msg`Electron main`", "msg`mncode desktop main`"],
  ["msg`Electron utility`", "msg`mncode desktop utility`"],
  ["msg`T3 process`", "msg`mncode process`"],
  ["gt`Electron main process`", "gt`mncode desktop main process`"],
];

const EN_CATALOG_REPLACEMENTS: ReadonlyArray<Replacement> = [
  ["T3 Connect", "OpenConnect"],
  ["T3 Code", "mncode"],
  ["T3 Account", "mncode Account"],
  ["T3 account", "mncode account"],
  ["T3 home", "mncode home"],
  ["T3 server", "mncode server"],
  ["T3 Server", "mncode Server"],
  ["T3 desktop", "mncode desktop"],
  ["T3 thread", "mncode thread"],
  ["T3 tool", "mncode tool"],
  ["T3 team", "mncode team"],
  ["T3 system", "mncode system"],
  ["Electron main process", "mncode desktop main process"],
  ["Electron main", "mncode desktop main"],
  ["Electron utility", "mncode desktop utility"],
  ["T3 process", "mncode process"],
];

const LOCALE_CATALOG_REPLACEMENTS: ReadonlyArray<Replacement> = [
  ["T3 Connect", "OpenConnect"],
  ["T3 Code", "mncode"],
  ["T3-Connect", "OpenConnect"],
  ["T3-Code", "mncode"],
  ["T3 Account", "mncode Account"],
  ["T3 account", "mncode account"],
  ["T3 home", "mncode home"],
  ["T3-Home", "mncode-Home"],
  ["T3 server", "mncode server"],
  ["T3 Server", "mncode Server"],
  ["T3 desktop", "mncode desktop"],
  ["T3 thread", "mncode thread"],
  ["T3-Thread", "mncode-Thread"],
  ["T3 tool", "mncode tool"],
  ["T3 team", "mncode team"],
  ["T3-Team", "mncode-Team"],
  ["T3 system", "mncode system"],
  ["T3-System", "mncode-System"],
  ["T3-Prozess", "mncode-Prozess"],
  ["T3コード", "mncode"],
  ["Electron", "mncode desktop"],
  ["T3 ", "mncode "],
];

const STALE_CATALOG_BRAND_STRINGS = ["T3 Code", "T3 Connect", "T3-Code", "T3-Connect"] as const;

const GT_APPS: Record<string, readonly [string, ...string[]]> = {
  "apps/web": [process.execPath, "node_modules/gt/bin/main.js", "generate"],
  "apps/mobile": [process.execPath, "node_modules/gt/bin/main.js", "generate"],
  "apps/desktop": [process.execPath, "node_modules/gt/bin/main.js", "generate"],
};

export function applyStringReplacements(
  input: string,
  replacements: ReadonlyArray<Replacement>,
): string {
  let output = input;
  for (const [from, to] of replacements) {
    output = output.replaceAll(from, to);
  }
  return output;
}

export function replaceInJsonValue(
  value: unknown,
  replacements: ReadonlyArray<Replacement>,
): unknown {
  if (typeof value === "string") {
    return applyStringReplacements(value, replacements);
  }
  if (Array.isArray(value)) {
    return value.map((item) => replaceInJsonValue(item, replacements));
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, replaceInJsonValue(v, replacements)]),
    );
  }
  return value;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).toSorted();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function shouldSyncFile(filePath: string): boolean {
  const base = NodePath.basename(filePath);
  if (SKIP_FILES.has(base)) return false;
  if (/\.(test|spec|fixture)\./.test(base)) return false;
  if (!ALLOWED_EXTENSIONS.has(NodePath.extname(base))) return false;
  const parts = filePath.split(NodePath.sep);
  return !parts.some((part) => SKIP_DIRS.has(part));
}

function walkFiles(dirPath: string, out: string[] = []): string[] {
  if (!NodeFS.existsSync(dirPath)) return out;
  for (const entry of NodeFS.readdirSync(dirPath, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = NodePath.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile() && shouldSyncFile(full)) {
      out.push(full);
    }
  }
  return out;
}

function readJson<T>(filePath: string): T {
  return JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as T;
}

interface AppCatalogSnapshot {
  readonly config: GtConfig;
  readonly catalogDir: string;
  readonly defaultLocale: string;
  readonly localesData: Record<string, Catalog>;
  readonly byMigratedEn: Map<string, Record<string, unknown>>;
}

function snapshotAppCatalogs(repoRoot: string): Map<string, AppCatalogSnapshot> {
  const snapshots = new Map<string, AppCatalogSnapshot>();
  for (const app of Object.keys(GT_APPS)) {
    const appDir = NodePath.join(repoRoot, app);
    const config = readJson<GtConfig>(NodePath.join(appDir, "gt.config.json"));
    const catalogDir = NodePath.join(appDir, NodePath.dirname(config.files.gt.output));
    const defaultLocale = config.defaultLocale;
    const enData = readJson<Catalog>(NodePath.join(catalogDir, `${defaultLocale}.json`));
    const localesData: Record<string, Catalog> = Object.fromEntries(
      config.locales.map((loc) => [
        loc,
        readJson<Catalog>(NodePath.join(catalogDir, `${loc}.json`)),
      ]),
    );
    const byMigratedEn = new Map<string, Record<string, unknown>>();
    for (const [key, enVal] of Object.entries(enData)) {
      const migratedEn = replaceInJsonValue(enVal, EN_CATALOG_REPLACEMENTS);
      const migratedEntries: Record<string, unknown> = Object.fromEntries(
        config.locales.map((loc) => [
          loc,
          replaceInJsonValue(localesData[loc]?.[key] ?? enVal, LOCALE_CATALOG_REPLACEMENTS),
        ]),
      );
      byMigratedEn.set(canonicalJson(migratedEn), migratedEntries);
    }
    snapshots.set(app, { config, catalogDir, defaultLocale, localesData, byMigratedEn });
  }
  return snapshots;
}

export interface SyncMncodeBrandResult {
  readonly changedSourceFiles: ReadonlyArray<string>;
  readonly staleCatalogLocales: ReadonlyArray<string>;
  readonly migratedApps: ReadonlyArray<{
    readonly app: string;
    readonly keys: number;
    readonly fallbackCount: number;
  }>;
}

function syncMncodeBrand(
  repoRoot: string,
  options: { readonly checkOnly?: boolean; readonly forceI18n?: boolean } = {},
): SyncMncodeBrandResult {
  const checkOnly = options.checkOnly === true;
  const forceI18n = options.forceI18n === true;

  const candidateFiles: string[] = [];
  for (const root of SOURCE_ROOTS) {
    walkFiles(NodePath.join(repoRoot, root), candidateFiles);
  }
  for (const rel of EXTRA_FILES) {
    const full = NodePath.join(repoRoot, rel);
    if (NodeFS.existsSync(full)) candidateFiles.push(full);
  }

  const snapshots = snapshotAppCatalogs(repoRoot);
  const changedSourceFiles: string[] = [];

  for (const filePath of candidateFiles) {
    const current = NodeFS.readFileSync(filePath, "utf8");
    const updated = applyStringReplacements(current, SOURCE_REPLACEMENTS);
    if (updated !== current) {
      changedSourceFiles.push(NodePath.relative(repoRoot, filePath));
      if (!checkOnly) {
        NodeFS.writeFileSync(filePath, updated, "utf8");
      }
    }
  }

  const staleCatalogLocales: string[] = [];
  for (const [app, snap] of snapshots) {
    for (const loc of [snap.defaultLocale, ...snap.config.locales]) {
      const catalogPath = NodePath.join(snap.catalogDir, `${loc}.json`);
      const text = NodeFS.readFileSync(catalogPath, "utf8");
      if (STALE_CATALOG_BRAND_STRINGS.some((needle) => text.includes(needle))) {
        staleCatalogLocales.push(`${app}:${loc}`);
      }
    }
  }

  if (checkOnly) {
    return { changedSourceFiles, staleCatalogLocales, migratedApps: [] };
  }

  const needsI18nSync =
    forceI18n || changedSourceFiles.length > 0 || staleCatalogLocales.length > 0;
  const migratedApps: Array<{
    readonly app: string;
    readonly keys: number;
    readonly fallbackCount: number;
  }> = [];

  if (needsI18nSync) {
    for (const [app, [command, ...args]] of Object.entries(GT_APPS)) {
      const appDir = NodePath.join(repoRoot, app);
      const snap = snapshots.get(app);
      if (!snap) continue;
      const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mncode-brand-i18n-"));
      let newEn: Catalog;
      try {
        const tmpConfig = NodePath.join(tmp, "gt.config.json");
        NodeFS.writeFileSync(
          tmpConfig,
          JSON.stringify({
            ...snap.config,
            locales: [],
            files: { gt: { output: `${tmp}/[locale].json` } },
          }),
        );
        const result = NodeChildProcess.spawnSync(command, [...args, "--config", tmpConfig], {
          cwd: appDir,
          encoding: "utf8",
        });
        if (result.status !== 0) {
          throw new Error(`gt generate failed in ${app}:\n${result.stdout}${result.stderr}`);
        }
        newEn = readJson<Catalog>(NodePath.join(tmp, `${snap.defaultLocale}.json`));
      } finally {
        NodeFS.rmSync(tmp, { recursive: true, force: true });
      }

      NodeFS.writeFileSync(
        NodePath.join(snap.catalogDir, `${snap.defaultLocale}.json`),
        `${JSON.stringify(newEn, null, 2)}\n`,
        "utf8",
      );

      let fallbackCount = 0;
      for (const loc of snap.config.locales) {
        const oldLoc = snap.localesData[loc] ?? {};
        const nextLoc: Catalog = {};
        for (const [key, enVal] of Object.entries(newEn)) {
          if (Object.hasOwn(oldLoc, key)) {
            nextLoc[key] = replaceInJsonValue(oldLoc[key], LOCALE_CATALOG_REPLACEMENTS);
          } else {
            const migrated = snap.byMigratedEn.get(canonicalJson(enVal));
            if (migrated && Object.hasOwn(migrated, loc)) {
              nextLoc[key] = migrated[loc];
            } else {
              nextLoc[key] = enVal;
              fallbackCount += 1;
            }
          }
        }
        NodeFS.writeFileSync(
          NodePath.join(snap.catalogDir, `${loc}.json`),
          `${JSON.stringify(nextLoc, null, 2)}\n`,
          "utf8",
        );
      }
      migratedApps.push({ app, keys: Object.keys(newEn).length, fallbackCount });
    }
  }

  return { changedSourceFiles, staleCatalogLocales, migratedApps };
}

if (import.meta.main) {
  const args = new Set(process.argv.slice(2));
  const checkOnly = args.has("--check");
  const forceI18n = args.has("--force-i18n");
  const repoRoot = NodePath.resolve(import.meta.dirname, "..");
  const result = syncMncodeBrand(repoRoot, { checkOnly, forceI18n });

  if (checkOnly) {
    if (result.changedSourceFiles.length > 0 || result.staleCatalogLocales.length > 0) {
      console.error("mncode brand drift detected:");
      for (const file of result.changedSourceFiles) console.error(`  source: ${file}`);
      for (const loc of result.staleCatalogLocales) console.error(`  catalog: ${loc}`);
      console.error("\nRun `vp run brand:sync` to update UI copy and i18n catalogs.");
      process.exitCode = 1;
    } else {
      console.log("mncode brand strings and i18n catalogs are clean.");
    }
  } else {
    console.log(`Updated ${result.changedSourceFiles.length} source file(s).`);
    for (const item of result.migratedApps) {
      console.log(`Migrated ${item.app}: ${item.keys} keys (fallback=${item.fallbackCount}).`);
    }
    if (result.changedSourceFiles.length === 0 && result.migratedApps.length === 0) {
      console.log("mncode brand strings and i18n catalogs are already up to date.");
    }
  }
}
