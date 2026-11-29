// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";

const repoRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");

const workspaceFiles = [
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "apps/server/package.json",
  "apps/desktop/package.json",
  "apps/web/package.json",
  "apps/mobile/package.json",
  "apps/mobile/modules/t3-highlights/package.json",
  "apps/mobile/modules/t3-source-text/package.json",
  "apps/mobile/modules/t3-review-diff/package.json",
  "apps/mobile/modules/t3-terminal/package.json",
  "apps/marketing/package.json",
  "infra/relay/package.json",
  "oxlint-plugin-t3code/package.json",
  "packages/client-runtime/package.json",
  "packages/contracts/package.json",
  "packages/shared/package.json",
  "packages/ssh/package.json",
  "packages/tailscale/package.json",
  "packages/provider-core/package.json",
  "packages/provider-testing/package.json",
  "packages/provider-pi/package.json",
  "packages/provider-acp/package.json",
  "packages/provider-acp-registry/package.json",
  "packages/provider-cursor/package.json",
  "packages/provider-fx/package.json",
  "packages/provider-grok/package.json",
  "packages/provider-kiro/package.json",
  "packages/provider-muse/package.json",
  "packages/provider-opencode/package.json",
  "packages/issue-tracker-linear/package.json",
  "packages/secret-provider-core/package.json",
  "packages/secret-provider-definitions/package.json",
  "packages/secret-provider-onepassword/package.json",
  "packages/source-control-azure-devops/package.json",
  "packages/source-control-bitbucket/package.json",
  "packages/source-control-core/package.json",
  "packages/source-control-cursor-origin/package.json",
  "packages/source-control-definitions/package.json",
  "packages/source-control-forgejo/package.json",
  "packages/source-control-gitcafe/package.json",
  "packages/source-control-github/package.json",
  "packages/source-control-gitlab/package.json",
  "packages/source-control-tanstack-source/package.json",
  "packages/source-control-testing/package.json",
  "packages/effect-acp/package.json",
  "packages/effect-codex-app-server/package.json",
  "scripts/package.json",
] as const;

function copyWorkspaceManifestFixture(targetRoot: string): void {
  for (const relativePath of workspaceFiles) {
    const sourcePath = NodePath.resolve(repoRoot, relativePath);
    const destinationPath = NodePath.resolve(targetRoot, relativePath);
    NodeFS.mkdirSync(NodePath.dirname(destinationPath), { recursive: true });
    NodeFS.cpSync(sourcePath, destinationPath);
  }

  // Fork tarballs that file: dependencies install from.
  for (const forks of ["apps/mobile/deps", "apps/web/deps"]) {
    const source = NodePath.resolve(repoRoot, forks);
    if (NodeFS.existsSync(source)) {
      NodeFS.cpSync(source, NodePath.resolve(targetRoot, forks), { recursive: true });
    }
  }

  const patchesDirectory = NodePath.resolve(repoRoot, "patches");
  if (NodeFS.existsSync(patchesDirectory)) {
    NodeFS.cpSync(patchesDirectory, NodePath.resolve(targetRoot, "patches"), { recursive: true });
  }
}

function writeMacManifestFixtures(targetRoot: string): { arm64Path: string; x64Path: string } {
  const assetDirectory = NodePath.resolve(targetRoot, "release-assets");
  NodeFS.mkdirSync(assetDirectory, { recursive: true });

  const arm64Path = NodePath.resolve(assetDirectory, "latest-mac.yml");
  const x64Path = NodePath.resolve(assetDirectory, "latest-mac-x64.yml");

  NodeFS.writeFileSync(
    arm64Path,
    `version: 9.9.9-smoke.0
files:
  - url: T3-Code-9.9.9-smoke.0-arm64.zip
    sha512: arm64zip
    size: 125621344
  - url: T3-Code-9.9.9-smoke.0-arm64.dmg
    sha512: arm64dmg
    size: 131754935
path: T3-Code-9.9.9-smoke.0-arm64.zip
sha512: arm64zip
releaseDate: '2026-03-08T10:32:14.587Z'
`,
  );

  NodeFS.writeFileSync(
    x64Path,
    `version: 9.9.9-smoke.0
files:
  - url: T3-Code-9.9.9-smoke.0-x64.zip
    sha512: x64zip
    size: 132000112
  - url: T3-Code-9.9.9-smoke.0-x64.dmg
    sha512: x64dmg
    size: 138148807
path: T3-Code-9.9.9-smoke.0-x64.zip
sha512: x64zip
releaseDate: '2026-03-08T10:36:07.540Z'
`,
  );

  return { arm64Path, x64Path };
}

function writeWindowsManifestFixtures(
  targetRoot: string,
  channel: string,
): { arm64Path: string; x64Path: string } {
  const assetDirectory = NodePath.resolve(targetRoot, "release-assets");
  NodeFS.mkdirSync(assetDirectory, { recursive: true });

  const arm64Path = NodePath.resolve(assetDirectory, `${channel}-win-arm64.yml`);
  const x64Path = NodePath.resolve(assetDirectory, `${channel}-win-x64.yml`);

  NodeFS.writeFileSync(
    arm64Path,
    `version: 9.9.9-smoke.0
files:
  - url: T3-Code-9.9.9-smoke.0-arm64.exe
    sha512: arm64exe
    size: 126621344
  - url: T3-Code-9.9.9-smoke.0-arm64.exe.blockmap
    sha512: arm64blockmap
    size: 152344
path: T3-Code-9.9.9-smoke.0-arm64.exe
sha512: arm64exe
releaseDate: '2026-03-08T10:32:14.587Z'
`,
  );

  NodeFS.writeFileSync(
    x64Path,
    `version: 9.9.9-smoke.0
files:
  - url: T3-Code-9.9.9-smoke.0-x64.exe
    sha512: x64exe
    size: 132000112
  - url: T3-Code-9.9.9-smoke.0-x64.exe.blockmap
    sha512: x64blockmap
    size: 160112
path: T3-Code-9.9.9-smoke.0-x64.exe
sha512: x64exe
releaseDate: '2026-03-08T10:36:07.540Z'
`,
  );

  return { arm64Path, x64Path };
}

function writeWindowsBuilderDebugFixtures(targetRoot: string): {
  arm64Path: string;
  x64Path: string;
} {
  const assetDirectory = NodePath.resolve(targetRoot, "release-assets");
  NodeFS.mkdirSync(assetDirectory, { recursive: true });

  const arm64Path = NodePath.resolve(assetDirectory, "builder-debug-win-arm64.yml");
  const x64Path = NodePath.resolve(assetDirectory, "builder-debug-win-x64.yml");
  const debugFixture = `arm64:
  firstOrDefaultFilePatterns:
    - '**/*'
nsis:
  script: |-
    !include "example.nsh"
`;

  NodeFS.writeFileSync(arm64Path, debugFixture);
  NodeFS.writeFileSync(x64Path, debugFixture);

  return { arm64Path, x64Path };
}
function assertContains(haystack: string, needle: string, message: string): void {
  if (!haystack.includes(needle)) {
    throw new Error(message);
  }
}

function assertExists(path: string, message: string): void {
  if (!NodeFS.existsSync(path)) {
    throw new Error(message);
  }
}

function assertPackageVersion(path: string, version: string): void {
  const packageJson = JSON.parse(NodeFS.readFileSync(path, "utf8")) as {
    readonly version?: unknown;
  };

  if (packageJson.version !== version) {
    throw new Error(`Expected ${path} to have version ${version}.`);
  }
}

function assertMissing(path: string, message: string): void {
  if (NodeFS.existsSync(path)) {
    throw new Error(message);
  }
}

// Release preflights run before `vp install`, from each workflow's own checkout. Rebuild that
// checkout from tracked files, with no node_modules anywhere, and drive the real entrypoints the
// way the workflow's github-script step does.
function workflowCheckout(workflow: string): (path: string) => boolean {
  const source = NodeFS.readFileSync(
    NodePath.resolve(repoRoot, ".github/workflows", workflow),
    "utf8",
  );
  const command = /git sparse-checkout set (--cone|--no-cone) ([^\n]+)/.exec(source);
  if (!command) throw new Error(`${workflow} has no sparse checkout.`);
  const patterns = command[2]!
    .trim()
    .split(/\s+/)
    .map((pattern) => pattern.replace(/^'|'$/g, ""));
  if (command[1] === "--no-cone") {
    if (
      patterns[0] !== "/*" ||
      !patterns.slice(1).every((pattern) => /^!\/[^*]+\/$/.test(pattern))
    ) {
      throw new Error(`Unsupported sparse checkout patterns in ${workflow}: ${patterns.join(" ")}`);
    }
    const excluded = patterns.slice(1).map((pattern) => pattern.slice(2));
    return (path) => !excluded.some((directory) => path.startsWith(directory));
  }
  // Cone mode: each directory recursively, plus the files directly inside each of its ancestors.
  const ancestors = new Set(
    patterns.flatMap((directory) =>
      directory.split("/").map((_, index, parts) => parts.slice(0, index).join("/")),
    ),
  );
  return (path) =>
    patterns.some((directory) => path.startsWith(`${directory}/`)) ||
    ancestors.has(NodePath.posix.dirname(path) === "." ? "" : NodePath.posix.dirname(path));
}

function copyWorkflowCheckout(workflow: string, targetRoot: string): void {
  const included = workflowCheckout(workflow);
  // Untracked files count too, so a smoke run before commit checks what the commit would check out.
  const files = NodeChildProcess.execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  for (const path of files.split("\0")) {
    const sourcePath = NodePath.resolve(repoRoot, path);
    if (
      !path ||
      !included(path) ||
      !NodeFS.statSync(sourcePath, { throwIfNoEntry: false })?.isFile()
    ) {
      continue;
    }
    const destinationPath = NodePath.resolve(targetRoot, path);
    NodeFS.mkdirSync(NodePath.dirname(destinationPath), { recursive: true });
    NodeFS.copyFileSync(sourcePath, destinationPath);
  }
  for (let directory = targetRoot; ; directory = NodePath.dirname(directory)) {
    assertMissing(
      NodePath.join(directory, "node_modules"),
      `Pre-install smoke found node_modules above ${targetRoot}.`,
    );
    if (NodePath.dirname(directory) === directory) break;
  }
}

const forkConnect = {
  T3CODE_CLERK_PUBLISHABLE_KEY: `pk_live_${btoa("accounts.fork.example.test$")}`,
  T3CODE_CLERK_JWT_TEMPLATE: "t3-relay",
  T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_fork",
  T3CODE_RELAY_URL: "https://relay.fork.example.test",
};
const forkWeb = {
  T3CODE_WEB_ROUTER_URL: "https://app.fork.example.test",
  T3CODE_WEB_LATEST_DOMAIN: "latest.fork.example.test",
  T3CODE_WEB_NIGHTLY_DOMAIN: "nightly.fork.example.test",
};
const releaseCommit = "a".repeat(40);
// The GitHub API is the only stub: a fork with no releases yet, and v1.2.3 published from main.
const githubScriptStubs = `
const context = {
  eventName: "workflow_dispatch",
  ref: "refs/heads/main",
  repo: { owner: "YmSaki", repo: "t3codeJP" },
  payload: { repository: { default_branch: "main" } },
  sha: "${releaseCommit}",
  runId: 100,
  runNumber: 23,
};
const assets = ["darwin-arm64.tar.gz", "linux-x64.tar.gz", "linux-arm64.tar.gz", "win32-x64.zip", "win32-arm64.zip"]
  .map((platform) => "t3-1.2.3-" + platform)
  .concat(["SHA256SUMS", "t3code-release.json", "install.sh", "install.ps1"])
  .map((name) => ({ name, state: "uploaded", size: 10 }));
const github = {
  graphql: async () => ({ repository: { releases: { nodes: [], pageInfo: { hasNextPage: false } } } }),
  rest: {
    actions: { getWorkflowRun: async () => ({ data: { created_at: "2026-11-24T23:55:00Z" } }) },
    repos: {
      compareCommitsWithBasehead: async () => ({ data: { status: "ahead" } }),
      getCommit: async () => ({ data: { sha: context.sha } }),
      getReleaseByTag: async () => ({
        data: { tag_name: "v1.2.3", draft: false, prerelease: false, published_at: "2026-11-27T00:00:00Z", assets },
      }),
    },
  },
};`;

function runPreflight(checkoutRoot: string, entry: string, env: Record<string, string>) {
  const driver = `${githubScriptStubs}
const outputs = {};
const core = { setOutput: (name, value) => { outputs[name] = value; }, notice: () => {} };
const { run } = require("./scripts/release/${entry}");
Promise.resolve().then(() => run({ github, context, core, env: JSON.parse(process.env.PREFLIGHT_ENV) })).then(
  () => process.stdout.write(JSON.stringify(outputs)),
  (error) => {
    process.stderr.write(error.name + (error.code ? " [" + error.code + "]" : "") + ": " + error.message);
    process.exitCode = 1;
  },
);`;
  const { NODE_OPTIONS: _nodeOptions, NODE_PATH: _nodePath, ...baseEnv } = process.env;
  const result = NodeChildProcess.spawnSync(process.execPath, ["-e", driver], {
    cwd: checkoutRoot,
    encoding: "utf8",
    env: { ...baseEnv, PREFLIGHT_ENV: JSON.stringify(env) },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr.trim() };
}

function assertPreInstallPreflights(root: string): void {
  const cases = [
    {
      workflow: "fork-release.yml",
      entry: "fork-release-preflight.ts",
      env: { DISPATCH_CHANNEL: "nightly", PUBLISH_ENABLED: "true", WEB_PUBLISH_ENABLED: "true" },
      valid: { ...forkWeb, ...forkConnect },
      output: ["tag", "v1.0.0-nightly.20261124.23"],
      invalid: forkConnect,
      error: "Set the three fork hosted Web repository variables before publishing hosted Web.",
    },
    {
      workflow: "fork-release.yml",
      entry: "fork-release-preflight.ts",
      env: {
        DISPATCH_CHANNEL: "nightly",
        PUBLISH_ENABLED: "true",
        DEFAULT_DISTRIBUTION: "windows",
        ...forkWeb,
        ...forkConnect,
      },
      valid: {},
      output: ["distribution", "windows"],
      invalid: { WEB_PUBLISH_ENABLED: "true" },
      error:
        "Hosted Web deployment requires distribution=all because it validates all platform CLI archives.",
    },
    {
      workflow: "fork-hosted-web.yml",
      entry: "fork-hosted-web-preflight.ts",
      env: { RELEASE_TAG: "v1.2.3", EXPECTED_RELEASE_SHA: releaseCommit, ...forkConnect },
      valid: forkWeb,
      output: ["routerUrl", "https://app.fork.example.test"],
      invalid: { ...forkWeb, T3CODE_WEB_ROUTER_URL: "https://app.t3.codes" },
      error: "T3CODE_WEB_ROUTER_URL must be a fork-owned HTTPS domain origin.",
    },
    {
      workflow: "deploy-relay.yml",
      entry: "deploy-relay-preflight.ts",
      env: {
        ...forkConnect,
        CLERK_JWT_AUDIENCE: "relay",
        RELAY_TUNNEL_ZONE_NAME: "tunnel.example.test",
      },
      valid: { RELAY_API_ZONE_NAME: "fork.example.test" },
      output: ["domain", "relay.fork.example.test"],
      invalid: { RELAY_API_ZONE_NAME: "t3.codes" },
      error: "Set both relay DNS zones to fork-owned Cloudflare zones.",
    },
  ] as const;
  for (const { workflow, entry, env, valid, output, invalid, error } of cases) {
    const checkoutRoot = NodePath.join(root, workflow);
    copyWorkflowCheckout(workflow, checkoutRoot);
    const passed = runPreflight(checkoutRoot, entry, { ...env, ...valid });
    if (passed.status !== 0 || JSON.parse(passed.stdout)[output[0]] !== output[1]) {
      throw new Error(`${entry} failed before install: ${passed.stderr || passed.stdout}`);
    }
    for (const [overrides, expected] of [
      [invalid, error],
      [
        { ...valid, T3CODE_MOBILE_UPDATES_ENABLED: "no" },
        "T3CODE_MOBILE_UPDATES_ENABLED must be unset, 0, or 1.",
      ],
    ] as const) {
      const rejected = runPreflight(checkoutRoot, entry, { ...env, ...overrides });
      if (rejected.status !== 1 || rejected.stderr !== `Error: ${expected}`) {
        throw new Error(
          `${entry} did not reject with "${expected}" before install: ${rejected.stderr}`,
        );
      }
    }
  }
}

const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-release-smoke-"));

try {
  assertPreInstallPreflights(NodePath.join(tempRoot, "preflight"));

  NodeChildProcess.execFileSync(
    process.execPath,
    ["--test", NodePath.resolve(repoRoot, ".github/scripts/relay-state-output.test.cjs")],
    { stdio: "inherit" },
  );

  copyWorkspaceManifestFixture(tempRoot);

  NodeChildProcess.execFileSync(
    process.execPath,
    [
      NodePath.resolve(repoRoot, "scripts/update-release-package-versions.ts"),
      "9.9.9-smoke.0",
      "--root",
      tempRoot,
    ],
    {
      cwd: repoRoot,
      stdio: "inherit",
    },
  );

  NodeChildProcess.execFileSync("vp", ["install", "--lockfile-only", "--ignore-scripts"], {
    cwd: tempRoot,
    stdio: "inherit",
  });

  const lockfile = NodeFS.readFileSync(NodePath.resolve(tempRoot, "pnpm-lock.yaml"), "utf8");
  assertContains(lockfile, "lockfileVersion:", "Expected pnpm-lock.yaml to be regenerated.");

  for (const relativePath of [
    "apps/server/package.json",
    "apps/desktop/package.json",
    "apps/web/package.json",
    "packages/contracts/package.json",
  ]) {
    assertPackageVersion(NodePath.resolve(tempRoot, relativePath), "9.9.9-smoke.0");
  }

  const nightlyReleaseMetadata = NodeChildProcess.execFileSync(
    process.execPath,
    [
      NodePath.resolve(repoRoot, "scripts/resolve-nightly-release.ts"),
      "--date",
      "20260413",
      "--run-number",
      "321",
      "--sha",
      "abcdef1234567890",
      "--root",
      tempRoot,
    ],
    {
      cwd: repoRoot,
      encoding: "utf8",
    },
  );
  assertContains(
    nightlyReleaseMetadata,
    "version=9.9.10-nightly.20260413.321",
    "Expected nightly metadata to contain the derived nightly version.",
  );
  assertContains(
    nightlyReleaseMetadata,
    "tag=v9.9.10-nightly.20260413.321",
    "Expected nightly metadata to contain the derived nightly tag.",
  );
  assertContains(
    nightlyReleaseMetadata,
    "name=T3 Code Nightly 9.9.10-nightly.20260413.321 (abcdef123456)",
    "Expected nightly metadata to include the short commit SHA in the release name.",
  );

  const { arm64Path, x64Path } = writeMacManifestFixtures(tempRoot);
  const { arm64Path: winArm64Path, x64Path: winX64Path } = writeWindowsManifestFixtures(
    tempRoot,
    "latest",
  );
  const mergedWindowsManifestPath = NodePath.resolve(tempRoot, "release-assets/latest.yml");
  const { arm64Path: nightlyWinArm64Path, x64Path: nightlyWinX64Path } =
    writeWindowsManifestFixtures(tempRoot, "nightly");
  const mergedNightlyWindowsManifestPath = NodePath.resolve(tempRoot, "release-assets/nightly.yml");
  const { arm64Path: previewWinArm64Path, x64Path: previewWinX64Path } =
    writeWindowsManifestFixtures(tempRoot, "preview");
  const mergedPreviewWindowsManifestPath = NodePath.resolve(tempRoot, "release-assets/preview.yml");
  const { arm64Path: winDebugArm64Path, x64Path: winDebugX64Path } =
    writeWindowsBuilderDebugFixtures(tempRoot);
  NodeChildProcess.execFileSync(
    process.execPath,
    [
      NodePath.resolve(repoRoot, "scripts/merge-release-update-manifests.ts"),
      NodePath.resolve(tempRoot, "release-assets"),
    ],
    {
      cwd: repoRoot,
      stdio: "inherit",
    },
  );

  const mergedManifest = NodeFS.readFileSync(arm64Path, "utf8");
  assertContains(
    mergedManifest,
    "T3-Code-9.9.9-smoke.0-arm64.zip",
    "Merged manifest is missing the arm64 asset.",
  );
  assertContains(
    mergedManifest,
    "T3-Code-9.9.9-smoke.0-x64.zip",
    "Merged manifest is missing the x64 asset.",
  );
  assertMissing(x64Path, "Release smoke unexpectedly kept the x64 macOS updater manifest.");

  const mergedWindowsManifest = NodeFS.readFileSync(mergedWindowsManifestPath, "utf8");
  assertContains(
    mergedWindowsManifest,
    "T3-Code-9.9.9-smoke.0-arm64.exe",
    "Merged Windows manifest is missing the arm64 asset.",
  );
  assertContains(
    mergedWindowsManifest,
    "T3-Code-9.9.9-smoke.0-x64.exe",
    "Merged Windows manifest is missing the x64 asset.",
  );
  const mergedNightlyWindowsManifest = NodeFS.readFileSync(
    mergedNightlyWindowsManifestPath,
    "utf8",
  );
  assertContains(
    mergedNightlyWindowsManifest,
    "T3-Code-9.9.9-smoke.0-arm64.exe",
    "Merged nightly Windows manifest is missing the arm64 asset.",
  );
  assertContains(
    mergedNightlyWindowsManifest,
    "T3-Code-9.9.9-smoke.0-x64.exe",
    "Merged nightly Windows manifest is missing the x64 asset.",
  );
  const mergedPreviewWindowsManifest = NodeFS.readFileSync(
    mergedPreviewWindowsManifestPath,
    "utf8",
  );
  assertContains(
    mergedPreviewWindowsManifest,
    "T3-Code-9.9.9-smoke.0-arm64.exe",
    "Merged preview Windows manifest is missing the arm64 asset.",
  );
  assertContains(
    mergedPreviewWindowsManifest,
    "T3-Code-9.9.9-smoke.0-x64.exe",
    "Merged preview Windows manifest is missing the x64 asset.",
  );
  assertMissing(
    winArm64Path,
    "Windows release smoke unexpectedly kept the arm64 updater manifest.",
  );
  assertMissing(winX64Path, "Windows release smoke unexpectedly kept the x64 updater manifest.");
  assertMissing(
    nightlyWinArm64Path,
    "Windows release smoke unexpectedly kept the nightly arm64 updater manifest.",
  );
  assertMissing(
    nightlyWinX64Path,
    "Windows release smoke unexpectedly kept the nightly x64 updater manifest.",
  );
  assertMissing(
    previewWinArm64Path,
    "Windows release smoke unexpectedly kept the preview arm64 updater manifest.",
  );
  assertMissing(
    previewWinX64Path,
    "Windows release smoke unexpectedly kept the preview x64 updater manifest.",
  );
  assertExists(
    winDebugArm64Path,
    "Windows release smoke unexpectedly removed the arm64 builder debug fixture.",
  );
  assertExists(
    winDebugX64Path,
    "Windows release smoke unexpectedly removed the x64 builder debug fixture.",
  );

  const windowsOnlyRoot = NodePath.resolve(tempRoot, "windows-only");
  writeWindowsManifestFixtures(windowsOnlyRoot, "latest");
  NodeChildProcess.execFileSync(
    process.execPath,
    [
      NodePath.resolve(repoRoot, "scripts/merge-release-update-manifests.ts"),
      "--platform",
      "win",
      NodePath.resolve(windowsOnlyRoot, "release-assets"),
    ],
    { cwd: repoRoot, stdio: "inherit" },
  );
  assertContains(
    NodeFS.readFileSync(NodePath.resolve(windowsOnlyRoot, "release-assets/latest.yml"), "utf8"),
    "T3-Code-9.9.9-smoke.0-arm64.exe",
    "Windows-only merge did not write the merged Windows manifest.",
  );

  Effect.runSync(Console.log("Release smoke checks passed."));
} finally {
  NodeFS.rmSync(tempRoot, { recursive: true, force: true });
}
