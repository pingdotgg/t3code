#!/usr/bin/env node
// rocc client static checks, run by rocc-telemetry-guard.sh: every URL host literal in shipped
// client code must be in scripts/rocc-client-hosts.txt, the mobile Expo config must default to no
// OTA updates / relay / OTLP / Clerk / EAS project, and no committed .env sets those. Needs Node 26.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const repoRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const problems = [];

const git = (args) => {
  const result = NodeChildProcess.spawnSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout;
};

// 1. Host allowlist. Hostnames must start alphanumeric, so glob literals like `https://*` are skipped.
const CLIENT_PATHS = [
  "apps/web/src",
  "apps/mobile/src",
  "apps/mobile/app.config.ts",
  "apps/desktop/src",
  "packages/client-runtime/src",
  "packages/shared/src",
];
const allowed = new Set(
  NodeFS.readFileSync(NodePath.join(repoRoot, "scripts", "rocc-client-hosts.txt"), "utf8")
    .split("\n")
    .map((line) => line.trim().toLowerCase())
    .filter((line) => line !== "" && !line.startsWith("#")),
);
const hostGrep = git([
  "grep",
  "-nIoE",
  "(https?|wss?)://[A-Za-z0-9][A-Za-z0-9._-]*",
  "--",
  ...CLIENT_PATHS,
  ":!*.test.*",
  ":!**/test/**",
  ":!**/translations/**",
]);
const used = new Set();
for (const line of hostGrep.split("\n").filter(Boolean)) {
  const match = /^(.+?):(\d+):[a-z]+:\/\/(.+)$/.exec(line);
  if (!match) continue;
  const host = match[3].toLowerCase();
  used.add(host);
  if (!allowed.has(host)) {
    problems.push(`${match[1]}:${match[2]}: host ${host} is not in scripts/rocc-client-hosts.txt`);
  }
}
for (const host of allowed) {
  if (!used.has(host)) {
    console.warn(`rocc-client-check: note: ${host} is allowlisted but no longer used`);
  }
}

// 2. Mobile config, evaluated with an empty environment. A root .env/.env.local would be merged in
// by loadRepoEnv, so the result then reflects what that machine would build.
const probe = `
const config = (await import("./apps/mobile/app.config.ts")).default;
console.log(JSON.stringify({ updates: config.updates ?? null, extra: config.extra ?? {} }));
`;
const evaluated = NodeChildProcess.spawnSync(
  process.execPath,
  ["--no-warnings", "--input-type=module", "-e", probe],
  { cwd: repoRoot, env: { PATH: process.env.PATH ?? "" }, encoding: "utf8" },
);
if (evaluated.status !== 0) {
  problems.push(`apps/mobile/app.config.ts could not be evaluated:\n${evaluated.stderr}`);
} else {
  const { updates, extra } = JSON.parse(evaluated.stdout);
  if (updates?.enabled !== false) problems.push("mobile config: updates.enabled must be false");
  if (updates?.url) problems.push(`mobile config: updates.url is set (${updates.url})`);
  const defaults = [
    ["extra.relay.url", extra.relay?.url],
    ["extra.observability.tracesUrl", extra.observability?.tracesUrl],
    ["extra.clerk.publishableKey", extra.clerk?.publishableKey],
    ["extra.eas.projectId", extra.eas?.projectId],
  ];
  for (const [name, value] of defaults) {
    if (value !== null && value !== undefined) {
      problems.push(`mobile config: ${name} defaults to a non-null value`);
    }
  }
}

// 3. Committed .env files must not set a relay, OTLP traces endpoint or Clerk key.
const ENV_ASSIGNMENT =
  /^\s*(?:export\s+)?(EXPO_PUBLIC_OTLP_TRACES_URL|T3CODE_RELAY_URL|[A-Z0-9_]*CLERK[A-Z0-9_]*KEY)\s*=\s*[^\s#]/;
const envFiles = git(["ls-files", "--", ".env*", "**/.env*", "**/*.env"])
  .split("\n")
  .filter(
    (file) =>
      file !== "" &&
      !file.startsWith(".repos/") &&
      !file.endsWith(".example") &&
      NodePath.basename(file).startsWith(".env"),
  );
for (const file of envFiles) {
  NodeFS.readFileSync(NodePath.join(repoRoot, file), "utf8")
    .split("\n")
    .forEach((text, index) => {
      const match = ENV_ASSIGNMENT.exec(text);
      if (match) problems.push(`${file}:${index + 1}: committed env file sets ${match[1]}`);
    });
}

if (problems.length > 0) {
  console.error("rocc-client-check: failed:");
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}
console.log(
  `rocc-client-check: ok (${used.size} hosts, mobile config, ${envFiles.length} env files)`,
);
