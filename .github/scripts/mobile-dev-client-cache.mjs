import { execFile } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const DIGEST_PATTERN = /^[a-f0-9]{64}$/;
const FINGERPRINT_PATTERN = /^[a-f0-9]{40,64}$/;
const APPS = /** @type {const} */ (["expo", "nitro"]);
const TARGETS = /** @type {const} */ ([
  { platform: "android", abi: "x86_64", app: "expo", variant: "development" },
  { platform: "android", abi: "x86_64", app: "nitro", variant: "nitro-development" },
  { platform: "ios", abi: null, app: "expo", variant: "development" },
  { platform: "ios", abi: null, app: "nitro", variant: "nitro-development" },
]);

const EXPO_FINGERPRINT_SCRIPT =
  "const f = require('expo/fingerprint'); f.createFingerprintAsync(process.cwd(), { platforms: [process.argv[1]], silent: true, ignorePaths: ['android/**', 'ios/**'], sourceSkips: f.DEFAULT_SOURCE_SKIPS | f.SourceSkips.ExpoConfigExtraSection }).then(fp => console.log('T3_NATIVE_FINGERPRINT=' + fp.hash)).catch(e => { console.error(e); process.exitCode = 1; });";

/**
 * @param {string} platform
 * @param {string} variant
 * @param {string | null} abi
 * @param {string} fingerprint
 */
export function cacheKey(platform, variant, abi, fingerprint) {
  return `${platform}/${variant}${abi ? `-${abi}` : ""}/${fingerprint}`;
}

/**
 * @param {"expo" | "nitro"} app
 * @param {"ios" | "android"} platform
 * @param {string} repoRoot
 */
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
      { cwd: path.join(repoRoot, "apps/mobile-nitro"), env, maxBuffer: 8 * 1024 * 1024 },
    );
    const hash = stdout.trim();
    if (!/^[a-f0-9]{64}$/.test(hash)) {
      throw new Error(`Nitro did not return a valid fingerprint for ${platform}: ${hash}`);
    }
    return hash;
  }

  const { stdout } = await execFileAsync(
    process.execPath,
    ["--eval", EXPO_FINGERPRINT_SCRIPT, platform],
    { cwd: path.join(repoRoot, "apps/mobile"), env, maxBuffer: 16 * 1024 * 1024 },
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

/**
 * Probes the shared native-client cache for a key without downloading the body.
 * Fails open (returns cached: false) on any non-200 status, missing digest, or error.
 *
 * @param {object} params
 * @param {string} params.endpoint
 * @param {string} params.key
 * @param {string} params.readToken
 * @param {typeof fetch} [params.fetchImpl]
 * @param {number} [params.timeoutMs]
 */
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

/**
 * Determines which Android and iOS dev-client apps are missing from the shared cache.
 *
 * @param {object} params
 * @param {string} params.endpoint
 * @param {string} params.readToken
 * @param {(app: "expo" | "nitro", platform: "ios" | "android") => Promise<string>} params.getFingerprint
 * @param {typeof fetch} [params.fetchImpl]
 * @param {number} [params.timeoutMs]
 */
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

/**
 * @param {Awaited<ReturnType<typeof planMissingDevClients>>} plan
 */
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
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const { endpoint } = JSON.parse(readFileSync(path.join(repoRoot, ".task-cache.json"), "utf8"));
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
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `android_apps=${androidJson}\nios_apps=${iosJson}\n`,
    );
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatSummaryMarkdown(plan));
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  await main();
}
