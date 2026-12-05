#!/usr/bin/env node
/**
 * Automated mTalk fork invariant guard (`vp run check:mtalk`).
 * Exits 0 only when all privacy, zero-telemetry, and identity invariants hold.
 * Must FAIL on upstream `pingdotgg/t3code` and PASS on `markwai/t3code`.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../..");

export interface Violation {
  readonly rule: string;
  readonly file: string;
  readonly detail: string;
}

const FORBIDDEN_PATHS = [
  "infra/relay",
  "infra/task-cache",
  "apps/marketing",
  ".task-cache.json",
  "apps/desktop/src/app/DesktopClerk.test.ts",
  "apps/web/src/cloud/managedAuth.test.ts",
] as const;

const ALLOWED_WORKFLOWS = new Set(["mtalk-ci.yml"]);

const FORBIDDEN_DEP_PATTERNS: ReadonlyArray<RegExp> = [
  /^@clerk\//,
  /^posthog/,
  /^expo-observe$/,
  /^@alchemy\.run\//,
];

const FORBIDDEN_HOST_PATTERNS: ReadonlyArray<{ readonly name: string; readonly re: RegExp }> = [
  { name: "PostHog analytics host", re: /\bingest\.t3\.codes\b/ },
  { name: "PostHog API key", re: /\bphc_[A-Za-z0-9]{16,}\b/ },
  { name: "Axiom telemetry host", re: /\bapi\.axiom\.co\b/ },
  { name: "Clerk host", re: /\bclerk\.t3\.codes\b/ },
  { name: "T3 Connect relay host", re: /\brelay\.t3\.codes\b/ },
];

const IDENTITY_CHECKS: ReadonlyArray<{
  readonly file: string;
  readonly mustContain: RegExp;
  readonly label: string;
}> = [
  {
    file: "apps/server/src/config.ts",
    mustContain: /DEFAULT_PORT\s*=\s*4773\b/,
    label: "Server DEFAULT_PORT must be 4773",
  },
  {
    file: "apps/desktop/src/app/DesktopApp.ts",
    mustContain: /DEFAULT_DESKTOP_BACKEND_PORT\s*=\s*4773\b/,
    label: "Desktop DEFAULT_DESKTOP_BACKEND_PORT must be 4773",
  },
  {
    file: "scripts/mtalk/mobile-identity.ts",
    mustContain: /production: identity\("mTalk", "mtalk", "com\.markwai\.mtalk"\)/,
    label: "Mobile production app must be mTalk, scheme mtalk, bundle ID com.markwai.mtalk",
  },
  {
    file: "apps/mobile/app.config.ts",
    mustContain: /iosBundleIdentifier: MOBILE_IDENTITY\.production\.bundleId/,
    label: "Mobile app config must take its identity from scripts/mtalk/mobile-identity.ts",
  },
  {
    file: "apps/desktop/package.json",
    mustContain: /"productName":\s*"mTalk"/,
    label: "Desktop productName must be mTalk",
  },
  {
    file: "apps/server/src/telemetry/AnalyticsService.ts",
    mustContain: /disabled|no-op|noop/i,
    label: "Server AnalyticsService must remain disabled",
  },
  {
    file: "apps/mobile/src/features/cloud/publicConfig.ts",
    mustContain: /return false;/,
    label: "Mobile hasCloudPublicConfig must return false",
  },
];

function isForbiddenDep(name: string): boolean {
  return FORBIDDEN_DEP_PATTERNS.some((re) => re.test(name));
}

function listTrackedFiles(rootDir: string): ReadonlyArray<string> {
  try {
    const out = NodeChildProcess.execFileSync("git", ["ls-files"], {
      cwd: rootDir,
      encoding: "utf8",
      // The default 1 MB is smaller than this repo's file list, and the overflow threw into the
      // catch below, so every file-based rule ran on nothing.
      maxBuffer: 256 * 1024 * 1024,
    });
    return (
      out
        .split("\n")
        .map((line) => line.trim())
        // `.repos/` holds vendored read-only references, not code the app ships.
        .filter((line) => line.length > 0 && !line.startsWith(".repos/"))
    );
  } catch {
    return [];
  }
}

export function checkInvariants(rootDir: string = REPO_ROOT): ReadonlyArray<Violation> {
  const violations: Violation[] = [];

  // 1. Forbidden paths must not exist.
  for (const rel of FORBIDDEN_PATHS) {
    if (NodeFS.existsSync(NodePath.join(rootDir, rel))) {
      violations.push({
        rule: "forbidden-path",
        file: rel,
        detail: `Forbidden upstream path exists: ${rel}`,
      });
    }
  }

  // 2. Workflow allowlist.
  const workflowDir = NodePath.join(rootDir, ".github/workflows");
  if (NodeFS.existsSync(workflowDir)) {
    for (const entry of NodeFS.readdirSync(workflowDir)) {
      if (!ALLOWED_WORKFLOWS.has(entry)) {
        violations.push({
          rule: "forbidden-workflow",
          file: `.github/workflows/${entry}`,
          detail: `Non-allowlisted workflow present: ${entry}`,
        });
      }
    }
  }

  // 3. Forbidden dependencies in package.json files and pnpm-workspace.yaml.
  const tracked = listTrackedFiles(rootDir);
  const manifestFiles = tracked.filter((f) => f === "package.json" || f.endsWith("/package.json"));
  for (const rel of manifestFiles) {
    const full = NodePath.join(rootDir, rel);
    if (!NodeFS.existsSync(full)) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(NodeFS.readFileSync(full, "utf8")) as Record<string, unknown>;
    } catch {
      continue;
    }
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
          violations.push({
            rule: "forbidden-dependency",
            file: rel,
            detail: `Forbidden dependency "${depName}" in ${section}`,
          });
        }
      }
    }
  }

  const workspaceYaml = NodePath.join(rootDir, "pnpm-workspace.yaml");
  if (NodeFS.existsSync(workspaceYaml)) {
    const content = NodeFS.readFileSync(workspaceYaml, "utf8");
    for (const line of content.split("\n")) {
      const m = /^\s*["']?([@a-zA-Z0-9._/-]+)["']?\s*:/.exec(line);
      if (m?.[1] && isForbiddenDep(m[1])) {
        violations.push({
          rule: "forbidden-catalog-dependency",
          file: "pnpm-workspace.yaml",
          detail: `Forbidden catalog entry "${m[1]}"`,
        });
      }
    }
  }

  // 4. Forbidden outbound hosts in non-test source files.
  const sourceFiles = tracked.filter(
    (f) =>
      (f.startsWith("apps/") || f.startsWith("packages/")) &&
      /\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(f) &&
      !/(?:\.test\.|\.spec\.|\/testkit\/|\/fixtures\/)/.test(f) &&
      !f.startsWith("scripts/mtalk/"),
  );
  for (const rel of sourceFiles) {
    const full = NodePath.join(rootDir, rel);
    if (!NodeFS.existsSync(full)) continue;
    const text = NodeFS.readFileSync(full, "utf8");
    for (const { name, re } of FORBIDDEN_HOST_PATTERNS) {
      if (re.test(text)) {
        violations.push({
          rule: "forbidden-host",
          file: rel,
          detail: `Contains ${name} (${re.source})`,
        });
      }
    }
  }

  // A merge that takes upstream's copy of a file whole brings its product name back.
  const brandFiles = [
    ...sourceFiles.filter((f) => !f.startsWith("apps/docs/")),
    ...tracked.filter((f) => /^apps\/[^/]+\/src\/i18n\/translations\/[^/]+\.json$/.test(f)),
  ];
  for (const rel of brandFiles) {
    const full = NodePath.join(rootDir, rel);
    if (!NodeFS.existsSync(full)) continue;
    const count = NodeFS.readFileSync(full, "utf8").split("T3 Code").length - 1;
    if (count > 0) {
      violations.push({
        rule: "upstream-brand",
        file: rel,
        detail: `Says "T3 Code" ${count} time(s); it should say mTalk`,
      });
    }
  }

  // Tooling that builds, installs or opens the mobile app must read scripts/mtalk/mobile-identity.ts.
  // Upstream hardcodes its own app in these files, and a merge brings that back.
  const upstreamMobileIdentity =
    /com\.t3tools\.t3code(?:\.dev|\.preview)?["`]|t3code(?:-dev|-preview)?:\/\/|["`/]T3Code(?:Dev)?[."`]|"t3code-dev"/;
  const toolingFiles = tracked.filter(
    (f) =>
      ((f.startsWith("scripts/") && !f.startsWith("scripts/mtalk/")) ||
        f.startsWith(".agents/skills/test-t3-mobile/")) &&
      /\.(?:ts|sh|md)$/.test(f) &&
      !f.startsWith("scripts/build-desktop-artifact"),
  );
  for (const rel of toolingFiles) {
    const full = NodePath.join(rootDir, rel);
    if (!NodeFS.existsSync(full)) continue;
    const match = upstreamMobileIdentity.exec(NodeFS.readFileSync(full, "utf8"));
    if (match) {
      violations.push({
        rule: "upstream-mobile-identity",
        file: rel,
        detail: `Names upstream's mobile app (${match[0]}); read scripts/mtalk/mobile-identity.ts instead`,
      });
    }
  }

  // 5. Required mTalk identity & disabled-feature checks.
  for (const check of IDENTITY_CHECKS) {
    const full = NodePath.join(rootDir, check.file);
    if (!NodeFS.existsSync(full)) {
      violations.push({
        rule: "identity-missing-file",
        file: check.file,
        detail: `Missing expected file for check: ${check.label}`,
      });
      continue;
    }
    const text = NodeFS.readFileSync(full, "utf8");
    if (!check.mustContain.test(text)) {
      violations.push({
        rule: "identity-mismatch",
        file: check.file,
        detail: check.label,
      });
    }
  }

  // 6. Wire compatibility check (peer link software ID stays t3code-peer-link).
  const contractsAuthFile = NodePath.join(rootDir, "packages/contracts/src/auth.ts");
  if (NodeFS.existsSync(contractsAuthFile)) {
    const text = NodeFS.readFileSync(contractsAuthFile, "utf8");
    if (!text.includes('"t3code-peer-link"')) {
      violations.push({
        rule: "wire-compat",
        file: "packages/contracts/src/auth.ts",
        detail: 'Peer link wire ID "t3code-peer-link" must not be rebranded',
      });
    }
  }

  return violations;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const targetDir = process.argv[2] ? NodePath.resolve(process.argv[2]) : REPO_ROOT;
  const violations = checkInvariants(targetDir);
  if (violations.length === 0) {
    console.log("check:mtalk PASSED (0 violations).");
    process.exit(0);
  }
  console.error(`check:mtalk FAILED (${violations.length} violation(s)):`);
  for (const v of violations) {
    console.error(`  [${v.rule}] ${v.file}: ${v.detail}`);
  }
  process.exit(1);
}
