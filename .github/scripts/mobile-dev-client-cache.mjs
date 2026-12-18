import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

const DIGEST_PATTERN = /^[a-f0-9]{64}$/;
const FINGERPRINT_PATTERN = /^[a-f0-9]{40,64}$/;
const APPS = ["expo", "nitro"];
const TARGETS = [
  { platform: "android", abi: "x86_64", app: "expo", variant: "development" },
  { platform: "android", abi: "x86_64", app: "nitro", variant: "nitro-development" },
  { platform: "ios", abi: null, app: "expo", variant: "development" },
  { platform: "ios", abi: null, app: "nitro", variant: "nitro-development" },
];

const EXPO_FINGERPRINT_SCRIPT =
  "const f = require('expo/fingerprint'); f.createFingerprintAsync(process.cwd(), { platforms: [process.argv[1]], silent: true, ignorePaths: ['android/**', 'ios/**'], sourceSkips: f.DEFAULT_SOURCE_SKIPS | f.SourceSkips.ExpoConfigExtraSection }).then(fp => console.log('T3_NATIVE_FINGERPRINT=' + fp.hash)).catch(e => { console.error(e); process.exitCode = 1; });";

export function cacheKey(platform, variant, abi, fingerprint) {
  return `${platform}/${variant}${abi ? `-${abi}` : ""}/${fingerprint}`;
}

export async function computeFingerprint(app, platform, repoRoot) {
  const env = {
    ...process.env,
    APP_VARIANT: "development",
    MOBILE_VERSION_POLICY: "appVersion",
    T3CODE_IOS_PERSONAL_TEAM: "0",
    CI: "1",
    EXPO_NO_GIT_STATUS: "1",
    COPYFILE_DISABLE: "1",
  };

  if (app === "nitro") {
    const { stdout } = await execFileAsync(
      process.execPath,
      ["scripts/native-fingerprint.ts", platform],
      { cwd: NodePath.join(repoRoot, "apps/mobile-nitro"), env, maxBuffer: 8 * 1024 * 1024 },
    );
    const hash = stdout.trim();
    if (!FINGERPRINT_PATTERN.test(hash)) {
      throw new Error(`Nitro did not return a valid fingerprint for ${platform}: ${hash}`);
    }
    return hash;
  }

  const { stdout } = await execFileAsync(
    process.execPath,
    ["--eval", EXPO_FINGERPRINT_SCRIPT, platform],
    { cwd: NodePath.join(repoRoot, "apps/mobile"), env, maxBuffer: 16 * 1024 * 1024 },
  );
  const hash = stdout
    .split("\n")
    .find((line) => line.startsWith("T3_NATIVE_FINGERPRINT="))
    ?.split("=")[1]
    ?.trim();
  if (!hash || !FINGERPRINT_PATTERN.test(hash)) {
    throw new Error(`Expo did not return a valid fingerprint for ${platform}`);
  }
  return hash;
}

// Header-only probe: cancels the response body immediately and fails open on any error.
export async function probeNativeClientCache({
  endpoint,
  key,
  readToken,
  fetchImpl = fetch,
  timeoutMs = 15_000,
}) {
  const url = `${endpoint.replace(/\/$/, "")}/native-clients/${key}`;
  const basic = Buffer.from(`ci-reader:${readToken}`).toString("base64");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { authorization: `Basic ${basic}` },
      signal: controller.signal,
    });
    const status = response.status;
    const digest = response.headers.get("x-t3-digest") ?? "";
    try {
      await response.body?.cancel();
    } catch {
      // Aborting the controller below also closes the underlying stream.
    }
    controller.abort();
    if (status === 200 && DIGEST_PATTERN.test(digest)) {
      return { cached: true, reason: "hit" };
    }
    if (status === 404) {
      return { cached: false, reason: "miss" };
    }
    if (status === 200) {
      return { cached: false, reason: "missing_digest" };
    }
    return { cached: false, reason: `http_${status}` };
  } catch (error) {
    return {
      cached: false,
      reason: `error:${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function planMissingDevClients({
  endpoint,
  readToken,
  getFingerprint,
  fetchImpl = fetch,
  timeoutMs = 15_000,
}) {
  if (!readToken) {
    return {
      androidApps: [...APPS],
      iosApps: [...APPS],
      results: TARGETS.map((target) => ({
        ...target,
        fingerprint: null,
        cached: false,
        reason: "no_read_token",
      })),
    };
  }

  const results = await Promise.all(
    TARGETS.map(async (target) => {
      try {
        const fingerprint = await getFingerprint(target.app, target.platform);
        const key = cacheKey(target.platform, target.variant, target.abi, fingerprint);
        const probe = await probeNativeClientCache({
          endpoint,
          key,
          readToken,
          fetchImpl,
          timeoutMs,
        });
        return { ...target, fingerprint, ...probe };
      } catch (error) {
        return {
          ...target,
          fingerprint: null,
          cached: false,
          reason: `fingerprint_error:${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }),
  );

  const androidApps = results
    .filter((entry) => entry.platform === "android" && !entry.cached)
    .map((entry) => entry.app);
  const iosApps = results
    .filter((entry) => entry.platform === "ios" && !entry.cached)
    .map((entry) => entry.app);

  return { androidApps, iosApps, results };
}

export function formatSummaryMarkdown(plan) {
  const lines = [
    "### Mobile Dev Client cache check",
    "",
    "| Platform | App | Fingerprint | Cache | Action |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const entry of plan.results) {
    const fp = entry.fingerprint ? `\`${entry.fingerprint.slice(0, 12)}\`` : "_n/a_";
    const action = entry.cached ? "Skip build" : "Build";
    lines.push(`| ${entry.platform} | ${entry.app} | ${fp} | \`${entry.reason}\` | ${action} |`);
  }
  return `${lines.join("\n")}\n`;
}

async function main() {
  const repoRoot = NodePath.resolve(
    NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
    "../..",
  );
  const { endpoint } = JSON.parse(
    NodeFS.readFileSync(NodePath.join(repoRoot, ".task-cache.json"), "utf8"),
  );
  const readToken = (process.env.T3_TASK_CACHE_READ_TOKEN ?? "").trim();

  const plan = await planMissingDevClients({
    endpoint,
    readToken,
    getFingerprint: (app, platform) => computeFingerprint(app, platform, repoRoot),
  });

  const androidJson = JSON.stringify(plan.androidApps);
  const iosJson = JSON.stringify(plan.iosApps);

  for (const entry of plan.results) {
    const label = `${entry.platform}/${entry.app}`;
    const state = entry.cached ? "CACHED" : "BUILD";
    console.log(`${label}: ${state} (${entry.reason}) ${entry.fingerprint ?? ""}`.trim());
  }
  console.log(`android_apps=${androidJson}`);
  console.log(`ios_apps=${iosJson}`);

  if (process.env.GITHUB_OUTPUT) {
    NodeFS.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `android_apps=${androidJson}\nios_apps=${iosJson}\n`,
    );
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    NodeFS.appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatSummaryMarkdown(plan));
  }
}

const isDirectRun =
  process.argv[1] && NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url);
if (isDirectRun) {
  await main();
}
