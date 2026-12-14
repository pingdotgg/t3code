// Submits a packaged .xpi to Mozilla AMO API v5 (unlisted by default) and downloads the signed .xpi.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeZlib from "node:zlib";

const DEFAULT_AMO_API_BASE_URL = "https://addons.mozilla.org/api/v5/";
const DEFAULT_CHANNEL = "unlisted";
const DEFAULT_JWT_LIFETIME_SECONDS = 300;
const DEFAULT_POLL_INTERVAL_MS = 3_000;
const DEFAULT_VALIDATION_TIMEOUT_MS = 300_000;
const DEFAULT_APPROVAL_TIMEOUT_MS = 600_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_TRANSFER_TIMEOUT_MS = 120_000;
const USER_AGENT = "t3code-browser-extension-signer/1.0";

const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP_CENTRAL_SIGNATURE = 0x02014b50;
const ZIP_LOCAL_SIGNATURE = 0x04034b50;

const packageRoot = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "..",
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const normalizeBaseUrl = (raw) => {
  const url = new URL(raw);
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
};

export const createAmoJwt = ({
  issuer,
  secret,
  nowMs = Date.now(),
  expiresInSeconds = DEFAULT_JWT_LIFETIME_SECONDS,
  jti = NodeCrypto.randomUUID(),
}) => {
  if (!issuer || !secret) {
    throw new Error("AMO_JWT_ISSUER and AMO_JWT_SECRET are required.");
  }
  const issuedAt = Math.floor(nowMs / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      iss: issuer,
      jti,
      iat: issuedAt,
      exp: issuedAt + expiresInSeconds,
    }),
  ).toString("base64url");
  const signingInput = `${header}.${payload}`;
  const signature = NodeCrypto.createHmac("sha256", secret)
    .update(signingInput)
    .digest("base64url");
  return `${signingInput}.${signature}`;
};

export const readZipEntries = (buffer) => {
  const minEocdOffset = Math.max(0, buffer.length - 22 - 65_535);
  let eocdOffset = -1;
  for (let offset = buffer.length - 22; offset >= minEocdOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === ZIP_EOCD_SIGNATURE) {
      const commentLength = buffer.readUInt16LE(offset + 20);
      if (offset + 22 + commentLength === buffer.length) {
        eocdOffset = offset;
        break;
      }
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid XPI/ZIP archive: missing End of Central Directory record.");
  }

  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  const centralSize = buffer.readUInt32LE(eocdOffset + 12);
  const centralOffset = buffer.readUInt32LE(eocdOffset + 16);
  const centralEnd = centralOffset + centralSize;
  if (centralEnd > buffer.length) {
    throw new Error("Invalid XPI/ZIP archive: central directory exceeds buffer bounds.");
  }

  const entries = new Map();
  let cursor = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > centralEnd || buffer.readUInt32LE(cursor) !== ZIP_CENTRAL_SIGNATURE) {
      throw new Error("Invalid XPI/ZIP archive: malformed central directory header.");
    }
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString("utf8");
    entries.set(name, { method, compressedSize, uncompressedSize, localHeaderOffset });
    cursor += 46 + nameLength + extraLength + commentLength;
  }

  return entries;
};

export const readZipEntryBuffer = (buffer, entries, entryName) => {
  const entry = entries.get(entryName);
  if (!entry) return null;
  const offset = entry.localHeaderOffset;
  if (offset + 30 > buffer.length || buffer.readUInt32LE(offset) !== ZIP_LOCAL_SIGNATURE) {
    throw new Error(`Invalid XPI/ZIP archive: malformed local header for ${entryName}.`);
  }
  const nameLength = buffer.readUInt16LE(offset + 26);
  const extraLength = buffer.readUInt16LE(offset + 28);
  const dataStart = offset + 30 + nameLength + extraLength;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buffer.length) {
    throw new Error(`Invalid XPI/ZIP archive: truncated entry data for ${entryName}.`);
  }
  const raw = buffer.subarray(dataStart, dataEnd);
  if (entry.method === 0) return Buffer.from(raw);
  if (entry.method === 8) return NodeZlib.inflateRawSync(raw);
  throw new Error(`Unsupported ZIP compression method ${entry.method} for ${entryName}.`);
};

export const readManifestFromXpiBuffer = (buffer) => {
  const entries = readZipEntries(buffer);
  const manifestBytes = readZipEntryBuffer(buffer, entries, "manifest.json");
  if (!manifestBytes) {
    throw new Error("XPI archive does not contain manifest.json.");
  }
  return {
    entries,
    manifest: JSON.parse(manifestBytes.toString("utf8")),
  };
};

export const verifySignedXpiBuffer = (buffer, expected = {}) => {
  const { entries, manifest } = readManifestFromXpiBuffer(buffer);
  if (!entries.has("META-INF/mozilla.rsa") || !entries.has("META-INF/manifest.mf")) {
    throw new Error(
      "Downloaded XPI is missing Mozilla signature files (META-INF/mozilla.rsa and META-INF/manifest.mf).",
    );
  }
  const addonId = manifest.browser_specific_settings?.gecko?.id;
  const version = manifest.version;
  if (expected.addonId && addonId !== expected.addonId) {
    throw new Error(
      `Signed XPI gecko.id mismatch: expected ${expected.addonId}, got ${String(addonId)}.`,
    );
  }
  if (expected.version && version !== expected.version) {
    throw new Error(
      `Signed XPI version mismatch: expected ${expected.version}, got ${String(version)}.`,
    );
  }
  return { addonId, version, entryCount: entries.size };
};

const formatValidationFailure = (validation) => {
  const messages = Array.isArray(validation?.messages) ? validation.messages : [];
  if (messages.length === 0) {
    return `AMO validation failed:\n${JSON.stringify(validation, null, 2)}`;
  }
  const lines = messages.map((message) => {
    const location = message.file
      ? ` (${message.file}${message.line ? `:${message.line}` : ""})`
      : "";
    return `- [${message.type ?? "error"}] ${message.code ?? "UNKNOWN"}${location}: ${message.message ?? ""}`;
  });
  return `AMO validation failed:\n${lines.join("\n")}`;
};

const readJsonOrText = async (response) => {
  const text = await response.text();
  if (!text) return { json: null, text: "" };
  try {
    return { json: JSON.parse(text), text };
  } catch {
    return { json: null, text };
  }
};

const isRetryablePollStatus = (status) => status === 429 || status >= 500;

export const signXpiWithAmo = async ({
  inputPath,
  outputPath,
  issuer,
  secret,
  apiBaseUrl = DEFAULT_AMO_API_BASE_URL,
  channel = DEFAULT_CHANNEL,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  validationTimeoutMs = DEFAULT_VALIDATION_TIMEOUT_MS,
  approvalTimeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  sleepImpl = sleep,
  log = console.log,
}) => {
  if (!issuer || !secret) {
    throw new Error("Missing AMO credentials: set AMO_JWT_ISSUER and AMO_JWT_SECRET.");
  }

  const xpiBytes = await NodeFSP.readFile(inputPath);
  const { manifest } = readManifestFromXpiBuffer(xpiBytes);
  const addonId = manifest.browser_specific_settings?.gecko?.id;
  const version = manifest.version;
  if (typeof addonId !== "string" || addonId.length === 0) {
    throw new Error("Input XPI manifest.json must define browser_specific_settings.gecko.id.");
  }
  if (typeof version !== "string" || version.length === 0) {
    throw new Error("Input XPI manifest.json must define a non-empty version.");
  }
  const requiredData =
    manifest.browser_specific_settings?.gecko?.data_collection_permissions?.required;
  if (!Array.isArray(requiredData) || requiredData.length === 0) {
    throw new Error(
      "Input XPI manifest.json must declare browser_specific_settings.gecko.data_collection_permissions.required for AMO.",
    );
  }

  const baseUrl = normalizeBaseUrl(apiBaseUrl);
  const addonsUrl = new URL("addons/", baseUrl);

  const request = async (
    url,
    { method = "GET", body, contentType, accept = "application/json", timeoutMs } = {},
  ) => {
    const headers = {
      Authorization: `JWT ${createAmoJwt({ issuer, secret })}`,
      Accept: accept,
      "User-Agent": USER_AGENT,
    };
    if (contentType) headers["Content-Type"] = contentType;
    return fetchImpl(url, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS),
    });
  };

  const requestJson = async (url, options, context) => {
    const response = await request(url, options);
    const { json, text } = await readJsonOrText(response);
    if (!response.ok) {
      const detail = json ? JSON.stringify(json, null, 2) : text || response.statusText;
      const err = new Error(`${context} (HTTP ${response.status}):\n${detail}`);
      err.status = response.status;
      err.payload = json;
      throw err;
    }
    if (json === null) {
      throw new Error(`${context}: expected JSON response from AMO.`);
    }
    return json;
  };

  const pollUntil = async ({ url, timeoutMs, context, check }) => {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const response = await request(url, { method: "GET" });
      if (!response.ok) {
        const { json, text } = await readJsonOrText(response);
        if (isRetryablePollStatus(response.status) && Date.now() < deadline) {
          await sleepImpl(pollIntervalMs);
          continue;
        }
        const detail = json ? JSON.stringify(json, null, 2) : text || response.statusText;
        throw new Error(`${context} polling failed (HTTP ${response.status}):\n${detail}`);
      }
      const { json } = await readJsonOrText(response);
      if (json === null) {
        throw new Error(`${context} polling returned non-JSON response.`);
      }
      const result = check(json);
      if (result !== null) return result;
      if (Date.now() >= deadline) {
        throw new Error(`${context} timed out after ${timeoutMs}ms.`);
      }
      await sleepImpl(pollIntervalMs);
    }
  };

  log(
    `Uploading ${NodePath.basename(inputPath)} (${addonId} v${version}, channel=${channel}) to AMO...`,
  );
  const form = new FormData();
  form.set("channel", channel);
  form.set(
    "upload",
    new File([xpiBytes], NodePath.basename(inputPath), { type: "application/x-xpinstall" }),
  );
  const uploadCreated = await requestJson(
    new URL("upload/", addonsUrl),
    { method: "POST", body: form, timeoutMs: DEFAULT_TRANSFER_TIMEOUT_MS },
    "AMO upload failed",
  );
  if (typeof uploadCreated.uuid !== "string" || uploadCreated.uuid.length === 0) {
    throw new Error(
      `AMO upload response did not include an upload uuid: ${JSON.stringify(uploadCreated)}`,
    );
  }

  log(`Waiting for AMO validation (upload ${uploadCreated.uuid})...`);
  const validatedUuid = await pollUntil({
    url: new URL(`upload/${encodeURIComponent(uploadCreated.uuid)}/`, addonsUrl),
    timeoutMs: validationTimeoutMs,
    context: "AMO validation",
    check: (detail) => {
      if (!detail.processed) return null;
      if (detail.valid) return detail.uuid;
      throw new Error(formatValidationFailure(detail.validation));
    },
  });

  log(`Submitting ${addonId} v${version} to AMO...`);
  let submitted;
  try {
    submitted = await requestJson(
      new URL(`addon/${encodeURIComponent(addonId)}/`, addonsUrl),
      {
        method: "PUT",
        contentType: "application/json",
        body: JSON.stringify({ version: { upload: validatedUuid } }),
      },
      "AMO add-on submission failed",
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error?.status === 400 && /already exists/i.test(message)) {
      throw new Error(
        `${message}\nHint: AMO requires a unique version per signing submission. Bump EXTENSION_VERSION or use the previously signed XPI from AMO Developer Hub.`,
        { cause: error },
      );
    }
    throw error;
  }

  const versionId = submitted.version?.id;
  const editUrl = submitted.version?.edit_url ?? null;
  if (versionId === undefined || versionId === null) {
    throw new Error(
      `AMO submission response did not include version.id: ${JSON.stringify(submitted)}`,
    );
  }

  log(`Waiting for AMO automated signing (versionId=${versionId})...`);
  const signedFileUrl = await pollUntil({
    url: new URL(
      `addon/${encodeURIComponent(addonId)}/versions/${encodeURIComponent(String(versionId))}/`,
      addonsUrl,
    ),
    timeoutMs: approvalTimeoutMs,
    context: editUrl ? `AMO signing (${editUrl})` : "AMO signing",
    check: (detail) => {
      const file = detail.file;
      if (!file) return null;
      if (file.status === "public" && typeof file.url === "string" && file.url.length > 0) {
        return file.url;
      }
      if (file.status === "disabled" || file.status === "rejected") {
        const suffix = editUrl ? ` See ${editUrl}` : "";
        throw new Error(`AMO signing failed with file status "${file.status}".${suffix}`);
      }
      return null;
    },
  });

  log(`Downloading signed XPI from AMO...`);
  const downloadResponse = await request(signedFileUrl, {
    method: "GET",
    accept: "*/*",
    timeoutMs: DEFAULT_TRANSFER_TIMEOUT_MS,
  });
  if (!downloadResponse.ok) {
    const { text } = await readJsonOrText(downloadResponse);
    throw new Error(
      `Downloading signed XPI failed (HTTP ${downloadResponse.status}): ${text || downloadResponse.statusText}`,
    );
  }
  const signedBytes = Buffer.from(await downloadResponse.arrayBuffer());
  const verified = verifySignedXpiBuffer(signedBytes, { addonId, version });

  await NodeFSP.mkdir(NodePath.dirname(outputPath), { recursive: true });
  const tempPath = `${outputPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    await NodeFSP.writeFile(tempPath, signedBytes);
    await NodeFSP.rename(tempPath, outputPath);
  } catch (error) {
    await NodeFSP.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }

  log(
    `Signed XPI verified and saved to ${outputPath} (${verified.addonId} v${verified.version}, ${signedBytes.length} bytes)`,
  );
  return {
    outputPath,
    bytes: signedBytes.length,
    ...verified,
  };
};

export const parseCliArgs = (argv, env = process.env) => {
  const normalized = argv[0] === "--" ? argv.slice(1) : argv;
  const args = {
    inputPath: NodePath.join(packageRoot, "dist", "t3-browser-bridge.xpi"),
    outputPath: NodePath.join(packageRoot, "dist", "t3-browser-bridge-signed.xpi"),
    channel: env.AMO_SIGN_CHANNEL?.trim() || DEFAULT_CHANNEL,
    apiBaseUrl: env.AMO_API_BASE_URL?.trim() || DEFAULT_AMO_API_BASE_URL,
    validationTimeoutMs: DEFAULT_VALIDATION_TIMEOUT_MS,
    approvalTimeoutMs: DEFAULT_APPROVAL_TIMEOUT_MS,
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
  };

  const parsePositiveMs = (flag, raw) => {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error(`Expected positive milliseconds for ${flag}, got: ${raw}`);
    }
    return parsed;
  };

  for (let index = 0; index < normalized.length; index += 1) {
    const flag = normalized[index];
    const next = normalized[index + 1];
    if (flag === "--input" && next) {
      args.inputPath = NodePath.resolve(next);
      index += 1;
    } else if (flag === "--output" && next) {
      args.outputPath = NodePath.resolve(next);
      index += 1;
    } else if (flag === "--channel" && next) {
      args.channel = next;
      index += 1;
    } else if (flag === "--api-base-url" && next) {
      args.apiBaseUrl = next;
      index += 1;
    } else if (flag === "--validation-timeout-ms" && next) {
      args.validationTimeoutMs = parsePositiveMs(flag, next);
      index += 1;
    } else if (flag === "--approval-timeout-ms" && next) {
      args.approvalTimeoutMs = parsePositiveMs(flag, next);
      index += 1;
    } else if (flag === "--poll-interval-ms" && next) {
      args.pollIntervalMs = parsePositiveMs(flag, next);
      index += 1;
    } else {
      throw new Error(`Unknown or incomplete argument: ${flag}`);
    }
  }

  return args;
};

const isDirectExecution =
  process.argv[1] !== undefined &&
  NodeURL.pathToFileURL(NodePath.resolve(process.argv[1])).href === import.meta.url;

if (isDirectExecution) {
  const cli = parseCliArgs(process.argv.slice(2), process.env);
  await signXpiWithAmo({
    ...cli,
    issuer: process.env.AMO_JWT_ISSUER?.trim(),
    secret: process.env.AMO_JWT_SECRET?.trim(),
  });
}
