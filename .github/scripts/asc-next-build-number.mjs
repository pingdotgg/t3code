import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

const DEFAULT_API_BASE_URL = "https://api.appstoreconnect.apple.com";
const DEFAULT_BUNDLE_ID = "com.t3tools.nitrotrial";
const DEFAULT_PBXPROJ_PATH = "apps/mobile-nitro/ios/ReactNitro.xcodeproj/project.pbxproj";
const POSITIVE_INT_RE = /^[1-9]\d*$/;

function toBase64Url(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

export function createAscJwt({
  keyId,
  issuerId,
  privateKeyPem,
  nowSeconds = Math.floor(Date.now() / 1000),
}) {
  if (!keyId) throw new Error("Missing App Store Connect key ID (APPLE_API_KEY_ID).");
  if (!issuerId) throw new Error("Missing App Store Connect issuer ID (APPLE_API_ISSUER).");
  if (!privateKeyPem) throw new Error("Missing App Store Connect private key PEM.");

  const header = toBase64Url(JSON.stringify({ alg: "ES256", kid: keyId, typ: "JWT" }));
  const payload = toBase64Url(
    JSON.stringify({
      iss: issuerId,
      iat: nowSeconds,
      exp: nowSeconds + 15 * 60,
      aud: "appstoreconnect-v1",
    }),
  );
  const signingInput = `${header}.${payload}`;
  const signature = NodeCrypto.sign("sha256", Buffer.from(signingInput), {
    key: privateKeyPem,
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${toBase64Url(signature)}`;
}

export function readPbxprojMaxBuildNumber(pbxprojText) {
  let max = 0;
  for (const match of pbxprojText.matchAll(/\bCURRENT_PROJECT_VERSION\s*=\s*"?(\d+)"?\s*;/g)) {
    const value = Number.parseInt(match[1], 10);
    if (Number.isSafeInteger(value) && value > max) {
      max = value;
    }
  }
  return max;
}

// App Store Connect lists an upload only minutes after it finishes, so the number of the
// last upload this workflow recorded counts as well.
export function computeNextBuildNumber({
  ascBuildNumbers = [],
  pbxprojMax = 0,
  lastUploaded = "",
  override = "",
}) {
  const trimmedOverride = String(override ?? "").trim();
  if (trimmedOverride !== "") {
    if (!POSITIVE_INT_RE.test(trimmedOverride)) {
      throw new Error(
        `Invalid build_number override "${trimmedOverride}": expected a positive integer.`,
      );
    }
    return trimmedOverride;
  }

  let maxBuild = Number.isSafeInteger(pbxprojMax) && pbxprojMax > 0 ? pbxprojMax : 0;
  for (const raw of [...ascBuildNumbers, lastUploaded]) {
    const trimmed = String(raw ?? "").trim();
    if (!POSITIVE_INT_RE.test(trimmed)) continue;
    const parsed = Number.parseInt(trimmed, 10);
    if (Number.isSafeInteger(parsed) && parsed > maxBuild) {
      maxBuild = parsed;
    }
  }
  return String(maxBuild + 1);
}

async function ascJson(url, token, fetchImpl) {
  const response = await fetchImpl(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`App Store Connect API ${response.status} for ${url}: ${body.slice(0, 500)}`);
  }
  return response.json();
}

export async function fetchAscBuildNumbers({
  bundleId,
  token,
  fetchImpl = globalThis.fetch,
  apiBaseUrl = DEFAULT_API_BASE_URL,
}) {
  const base = apiBaseUrl.replace(/\/+$/g, "");
  const appsUrl = `${base}/v1/apps?filter[bundleId]=${encodeURIComponent(bundleId)}`;
  const appsPayload = await ascJson(appsUrl, token, fetchImpl);
  const app = Array.isArray(appsPayload?.data) ? appsPayload.data[0] : undefined;
  if (!app?.id) {
    throw new Error(`No App Store Connect app found for bundleId "${bundleId}".`);
  }

  const buildsUrl = `${base}/v1/builds?filter[app]=${encodeURIComponent(app.id)}&sort=-uploadedDate&limit=200&fields[builds]=version`;
  const buildsPayload = await ascJson(buildsUrl, token, fetchImpl);
  const builds = Array.isArray(buildsPayload?.data) ? buildsPayload.data : [];
  return builds
    .map((build) => build?.attributes?.version)
    .filter((version) => typeof version === "string" && version.length > 0);
}

export async function resolveNextBuildNumber({
  bundleId = DEFAULT_BUNDLE_ID,
  pbxprojPath = DEFAULT_PBXPROJ_PATH,
  lastUploaded = "",
  override = "",
  keyId,
  issuerId,
  privateKeyPem,
  fetchImpl = globalThis.fetch,
  apiBaseUrl = DEFAULT_API_BASE_URL,
  nowSeconds,
}) {
  const trimmedOverride = String(override ?? "").trim();
  if (trimmedOverride !== "") {
    return computeNextBuildNumber({ override: trimmedOverride });
  }

  const pbxprojText = NodeFS.readFileSync(pbxprojPath, "utf8");
  const pbxprojMax = readPbxprojMaxBuildNumber(pbxprojText);
  const token = createAscJwt({ keyId, issuerId, privateKeyPem, nowSeconds });
  const ascBuildNumbers = await fetchAscBuildNumbers({
    bundleId,
    token,
    fetchImpl,
    apiBaseUrl,
  });
  return computeNextBuildNumber({ ascBuildNumbers, pbxprojMax, lastUploaded });
}

function parseArgs(argv) {
  const parsed = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`Missing value for --${key}`);
    }
    parsed[key] = value;
    i += 1;
  }
  return parsed;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const bundleId = args["bundle-id"] ?? process.env.ASC_BUNDLE_ID ?? DEFAULT_BUNDLE_ID;
  const pbxprojPath = args.pbxproj ?? process.env.PBXPROJ_PATH ?? DEFAULT_PBXPROJ_PATH;
  const override = args.override ?? process.env.BUILD_NUMBER_OVERRIDE ?? "";
  const lastUploaded = args["last-uploaded"] ?? process.env.LAST_UPLOADED_BUILD ?? "";
  const keyId = args["key-id"] ?? process.env.APPLE_API_KEY_ID ?? "";
  const issuerId = args["issuer-id"] ?? process.env.APPLE_API_ISSUER ?? "";
  const keyPath = args["key-path"] ?? process.env.APPLE_API_KEY_PATH ?? "";
  const privateKeyPem = keyPath
    ? NodeFS.readFileSync(keyPath, "utf8")
    : (process.env.APPLE_API_KEY ?? "");

  const nextBuild = await resolveNextBuildNumber({
    bundleId,
    pbxprojPath,
    lastUploaded,
    override,
    keyId,
    issuerId,
    privateKeyPem,
  });
  process.stdout.write(`${nextBuild}\n`);
}

if (process.argv[1] && NodeURL.pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
