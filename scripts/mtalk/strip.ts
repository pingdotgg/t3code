#!/usr/bin/env node
/**
 * Idempotent mechanical fork stripper (`scripts/mtalk/strip.ts`).
 * Safe to re-run after merging `upstream/main`: removes stripped directories,
 * upstream CI workflows, forbidden dependencies in manifests/catalog, and remote task cache.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

const STRIP_PATHS = [
  "infra/relay",
  "infra/task-cache",
  "apps/marketing",
  ".task-cache.json",
  "apps/desktop/src/app/DesktopClerk.test.ts",
  "apps/web/src/cloud/managedAuth.test.ts",
  "apps/web/src/components/clerk",
] as const;

const ALLOWED_WORKFLOWS = new Set(["mtalk-ci.yml"]);

const FORBIDDEN_DEP_PATTERNS: ReadonlyArray<RegExp> = [
  /^@clerk\//,
  /^posthog/,
  /^electron-updater$/,
  /^expo-updates$/,
  /^expo-observe$/,
  /^@alchemy\.run\//,
];

function isForbiddenDep(name: string): boolean {
  return FORBIDDEN_DEP_PATTERNS.some((re) => re.test(name));
}

export function runStrip(rootDir: string = REPO_ROOT): ReadonlyArray<string> {
  const actions: string[] = [];

  for (const rel of STRIP_PATHS) {
    const full = path.join(rootDir, rel);
    if (fs.existsSync(full)) {
      fs.rmSync(full, { recursive: true, force: true });
      actions.push(`removed ${rel}`);
    }
  }

  // Remove empty infra/ directory if nothing remains inside.
  const infraDir = path.join(rootDir, "infra");
  if (fs.existsSync(infraDir) && fs.readdirSync(infraDir).length === 0) {
    fs.rmdirSync(infraDir);
    actions.push("removed empty infra/");
  }

  // Remove non-allowlisted upstream GitHub workflows.
  const workflowDir = path.join(rootDir, ".github/workflows");
  if (fs.existsSync(workflowDir)) {
    for (const entry of fs.readdirSync(workflowDir)) {
      if (!ALLOWED_WORKFLOWS.has(entry)) {
        fs.rmSync(path.join(workflowDir, entry), { force: true });
        actions.push(`removed .github/workflows/${entry}`);
      }
    }
  }

  // Strip forbidden deps from pnpm-workspace.yaml (and remove apps/marketing or infra/* workspace globs).
  const workspacePath = path.join(rootDir, "pnpm-workspace.yaml");
  if (fs.existsSync(workspacePath)) {
    const original = fs.readFileSync(workspacePath, "utf8");
    const filtered = original
      .split("\n")
      .filter((line) => {
        if (/^\s*-\s*["']?(?:infra\/|apps\/marketing)/.test(line)) return false;
        const m = /^\s*["']?([@a-zA-Z0-9._/-]+)["']?\s*:/.exec(line);
        if (m?.[1] && isForbiddenDep(m[1])) return false;
        return true;
      })
      .join("\n");
    if (filtered !== original) {
      fs.writeFileSync(workspacePath, filtered, "utf8");
      actions.push("cleaned pnpm-workspace.yaml");
    }
  }

  // Strip forbidden deps from all package.json manifests under root, apps/*, packages/*.
  const manifestPaths: string[] = [path.join(rootDir, "package.json")];
  for (const group of ["apps", "packages"]) {
    const dir = path.join(rootDir, group);
    if (!fs.existsSync(dir)) continue;
    for (const child of fs.readdirSync(dir)) {
      const pkg = path.join(dir, child, "package.json");
      if (fs.existsSync(pkg)) manifestPaths.push(pkg);
    }
  }

  for (const pkgPath of manifestPaths) {
    const raw = fs.readFileSync(pkgPath, "utf8");
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }
    let changed = false;
    for (const section of [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
    ]) {
      const deps = parsed[section];
      if (!deps || typeof deps !== "object") continue;
      for (const depName of Object.keys(deps as Record<string, unknown>)) {
        if (isForbiddenDep(depName)) {
          delete (deps as Record<string, unknown>)[depName];
          changed = true;
        }
      }
    }
    if (changed) {
      fs.writeFileSync(pkgPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
      actions.push(`stripped forbidden deps in ${path.relative(rootDir, pkgPath)}`);
    }
  }

  return actions;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const actions = runStrip(REPO_ROOT);
  if (actions.length === 0) {
    console.log("strip: nothing to change.");
  } else {
    console.log(`strip: applied ${actions.length} change(s):`);
    for (const a of actions) console.log(`  - ${a}`);
  }
}
