// @effect-diagnostics nodeBuiltinImport:off - Direct filesystem and Web/Node crypto for native R2 SigV4 sync.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { SandboxBackupCredentials } from "@t3tools/contracts/sandbox";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http";

const R2_REGION = "auto";
const R2_SERVICE = "s3";
const REQUEST_TIMEOUT = "30 seconds";
const SYNC_CONCURRENCY = 4;

const ROOT_FILES = ["settings.json", "keybindings.json"] as const;
const SYNC_SUBTREES = ["attachments", "secrets"] as const;

export class SandboxBackupSyncError extends Schema.TaggedError<SandboxBackupSyncError>()(
  "SandboxBackupSyncError",
  {
    operation: Schema.Literals(["list", "get", "put", "delete"]),
    detail: Schema.String,
  },
) {}

const isSandboxBackupSyncError = Schema.is(SandboxBackupSyncError);

function sha256Hex(data: string | Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: string | Uint8Array, data: string): Uint8Array {
  return NodeCrypto.createHmac("sha256", key).update(data).digest();
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodeObjectPath(path: string): string {
  return path.split("/").map(encodeRfc3986).join("/");
}

function formatAmzDate(nowMs: number): { readonly amzDate: string; readonly dateStamp: string } {
  const iso = DateTime.formatIso(DateTime.makeUnsafe(nowMs)).replace(/[:-]|\.\d{3}/g, "");
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

export interface SignedS3Request {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** Signs a path-style Cloudflare R2 S3 request using AWS Signature Version 4. */
export function signS3Request(input: {
  readonly method: "GET" | "PUT" | "DELETE";
  readonly credentials: SandboxBackupCredentials;
  readonly key?: string | undefined;
  readonly query?: Readonly<Record<string, string>> | undefined;
  readonly body?: Uint8Array | undefined;
  readonly nowMs: number;
}): SignedS3Request {
  const endpoint = new URL(input.credentials.Endpoint);
  const basePath = endpoint.pathname.replace(/\/+$/, "");
  const encodedBucket = encodeRfc3986(input.credentials.Bucket);
  const encodedKey =
    input.key !== undefined && input.key.length > 0 ? `/${encodeObjectPath(input.key)}` : "";
  const canonicalUri = `${basePath}/${encodedBucket}${encodedKey}`;

  const queryEntries = Object.entries(input.query ?? {}).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const canonicalQuery = queryEntries
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join("&");

  const payloadHash = sha256Hex(input.body ?? new Uint8Array(0));
  const { amzDate, dateStamp } = formatAmzDate(input.nowMs);
  const host = endpoint.host;

  const signedHeaderMap: Record<string, string> = {
    host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    ...(input.credentials.Token.length > 0
      ? { "x-amz-security-token": input.credentials.Token }
      : {}),
  };
  const headerNames = Object.keys(signedHeaderMap).sort();
  const canonicalHeaders = headerNames.map((name) => `${name}:${signedHeaderMap[name]}\n`).join("");
  const signedHeaders = headerNames.join(";");

  const canonicalRequest = [
    input.method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${R2_REGION}/${R2_SERVICE}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${input.credentials.SecretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, R2_REGION);
  const kService = hmacSha256(kRegion, R2_SERVICE);
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = NodeCrypto.createHmac("sha256", kSigning).update(stringToSign).digest("hex");

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${input.credentials.AccessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const url = `${endpoint.origin}${canonicalUri}${canonicalQuery.length > 0 ? `?${canonicalQuery}` : ""}`;
  return {
    url,
    headers: {
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
      ...(input.credentials.Token.length > 0
        ? { "x-amz-security-token": input.credentials.Token }
        : {}),
      authorization,
    },
  };
}

function unescapeXml(value: string): string {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

function parseListObjectsV2Xml(xml: string): {
  readonly keys: ReadonlyArray<string>;
  readonly nextContinuationToken: string | undefined;
} {
  const keys: Array<string> = [];
  for (const match of xml.matchAll(
    /<Contents>[\s\S]*?<Key>([\s\S]*?)<\/Key>[\s\S]*?<\/Contents>/g,
  )) {
    const raw = match[1];
    if (raw !== undefined) {
      keys.push(unescapeXml(raw));
    }
  }
  const truncatedMatch = /<IsTruncated>(true|false)<\/IsTruncated>/i.exec(xml);
  const isTruncated = truncatedMatch?.[1]?.toLowerCase() === "true";
  const tokenMatch = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml);
  const nextContinuationToken =
    isTruncated && tokenMatch?.[1] !== undefined ? unescapeXml(tokenMatch[1]) : undefined;
  return { keys, nextContinuationToken };
}

function resolveSafeStatePath(stateDir: string, relativePosixPath: string): string | undefined {
  if (
    relativePosixPath.length === 0 ||
    relativePosixPath.startsWith("/") ||
    relativePosixPath.includes("\0") ||
    relativePosixPath.includes("\\")
  ) {
    return undefined;
  }
  const segments = relativePosixPath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return undefined;
  }
  const resolvedRoot = NodePath.resolve(stateDir);
  const resolvedTarget = NodePath.resolve(resolvedRoot, ...segments);
  if (!resolvedTarget.startsWith(`${resolvedRoot}${NodePath.sep}`)) {
    return undefined;
  }
  return resolvedTarget;
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === "ENOENT"
  );
}

function collectLocalFiles(stateDir: string): ReadonlyArray<{
  readonly relPath: string;
  readonly fullPath: string;
}> {
  const results: Array<{ readonly relPath: string; readonly fullPath: string }> = [];

  for (const fileName of ROOT_FILES) {
    const fullPath = NodePath.join(stateDir, fileName);
    try {
      if (NodeFS.statSync(fullPath).isFile()) {
        results.push({ relPath: fileName, fullPath });
      }
    } catch (error) {
      if (!isEnoent(error)) throw error;
    }
  }

  const walkDir = (dirPath: string, relPrefix: string) => {
    let entries: ReadonlyArray<NodeFS.Dirent>;
    try {
      entries = NodeFS.readdirSync(dirPath, { withFileTypes: true });
    } catch (error) {
      if (isEnoent(error)) return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.name.endsWith(".tmp") || entry.name.includes(".tmp.")) continue;
      const entryPath = NodePath.join(dirPath, entry.name);
      const entryRel = `${relPrefix}/${entry.name}`;
      if (entry.isDirectory()) {
        walkDir(entryPath, entryRel);
      } else if (entry.isFile()) {
        results.push({ relPath: entryRel, fullPath: entryPath });
      }
    }
  };

  for (const subtree of SYNC_SUBTREES) {
    walkDir(NodePath.join(stateDir, subtree), subtree);
  }

  return results;
}

const executeSigned = Effect.fn("SandboxBackupSync.executeSigned")(function* <
  A = void,
  E = never,
>(input: {
  readonly httpClient: HttpClient.HttpClient;
  readonly operation: SandboxBackupSyncError["operation"];
  readonly method: "GET" | "PUT" | "DELETE";
  readonly credentials: SandboxBackupCredentials;
  readonly key?: string | undefined;
  readonly query?: Readonly<Record<string, string>> | undefined;
  readonly body?: Uint8Array | undefined;
  readonly readBody?:
    | ((response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, E>)
    | undefined;
}) {
  const nowMs = yield* Clock.currentTimeMillis;
  const signed = signS3Request({
    method: input.method,
    credentials: input.credentials,
    key: input.key,
    query: input.query,
    body: input.body,
    nowMs,
  });
  let request =
    input.method === "GET"
      ? HttpClientRequest.get(signed.url)
      : input.method === "PUT"
        ? HttpClientRequest.put(signed.url)
        : HttpClientRequest.delete(signed.url);
  request = HttpClientRequest.setHeaders(request, signed.headers);
  if (input.body !== undefined) {
    request = HttpClientRequest.bodyUint8Array(request, input.body, "application/octet-stream");
  }
  const outcome = yield* Effect.gen(function* () {
    const response = yield* input.httpClient.execute(request);
    if (response.status < 200 || response.status >= 300) {
      return yield* new SandboxBackupSyncError({
        operation: input.operation,
        detail: `R2 ${input.operation} returned HTTP ${response.status}`,
      });
    }
    if (input.readBody === undefined) {
      return undefined as A;
    }
    return yield* input.readBody(response);
  }).pipe(
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.timeoutOption(REQUEST_TIMEOUT),
    Effect.mapError((error) =>
      isSandboxBackupSyncError(error)
        ? error
        : new SandboxBackupSyncError({
            operation: input.operation,
            detail: String(error),
          }),
    ),
  );
  if (Option.isNone(outcome)) {
    return yield* new SandboxBackupSyncError({
      operation: input.operation,
      detail: `R2 ${input.operation} request timed out`,
    });
  }
  return outcome.value;
});

function filesPrefix(credentials: SandboxBackupCredentials): string {
  return `${credentials.Prefix}files/`;
}

const listRemoteKeys = Effect.fn("SandboxBackupSync.listRemoteKeys")(function* (input: {
  readonly httpClient: HttpClient.HttpClient;
  readonly credentials: SandboxBackupCredentials;
}) {
  const prefix = filesPrefix(input.credentials);
  const allKeys: Array<string> = [];
  let continuationToken: string | undefined;

  for (;;) {
    const xml = yield* executeSigned({
      httpClient: input.httpClient,
      operation: "list",
      method: "GET",
      credentials: input.credentials,
      query: {
        "list-type": "2",
        prefix,
        ...(continuationToken === undefined ? {} : { "continuation-token": continuationToken }),
      },
      readBody: (response) => response.text,
    });
    const parsed = parseListObjectsV2Xml(xml);
    allKeys.push(...parsed.keys);
    if (parsed.nextContinuationToken === undefined) break;
    continuationToken = parsed.nextContinuationToken;
  }

  return allKeys;
});

export interface SandboxBackupSyncState {
  readonly digests: Map<string, string>;
  remoteInventoryLoaded: boolean;
}

export function createSandboxBackupSyncState(): SandboxBackupSyncState {
  return { digests: new Map<string, string>(), remoteInventoryLoaded: false };
}

/**
 * Restores all backed-up state files (`${Prefix}files/**`) from R2 into `stateDir`
 * with private permissions (`0600` files, `0700` dirs) and populates `syncState`.
 */
export const restoreSandboxFiles = Effect.fn("SandboxBackupSync.restore")(function* (input: {
  readonly stateDir: string;
  readonly credentials: SandboxBackupCredentials;
  readonly httpClient: HttpClient.HttpClient;
  readonly syncState?: SandboxBackupSyncState | undefined;
}) {
  const prefix = filesPrefix(input.credentials);
  const allKeys = yield* listRemoteKeys({
    httpClient: input.httpClient,
    credentials: input.credentials,
  });

  yield* Effect.forEach(
    allKeys,
    (objectKey) =>
      Effect.gen(function* () {
        if (!objectKey.startsWith(prefix)) return;
        const relPath = objectKey.slice(prefix.length);
        const destPath = resolveSafeStatePath(input.stateDir, relPath);
        if (destPath === undefined) return;

        const buffer = yield* executeSigned({
          httpClient: input.httpClient,
          operation: "get",
          method: "GET",
          credentials: input.credentials,
          key: objectKey,
          readBody: (response) => response.arrayBuffer,
        });
        const bytes = new Uint8Array(buffer);
        yield* Effect.sync(() => {
          NodeFS.mkdirSync(NodePath.dirname(destPath), { recursive: true, mode: 0o700 });
          const tmpPath = `${destPath}.tmp.${process.pid}`;
          NodeFS.writeFileSync(tmpPath, bytes, { mode: 0o600 });
          NodeFS.renameSync(tmpPath, destPath);
          input.syncState?.digests.set(relPath, sha256Hex(bytes));
        });
      }),
    { concurrency: SYNC_CONCURRENCY, discard: true },
  );
  if (input.syncState !== undefined) {
    input.syncState.remoteInventoryLoaded = true;
  }
});

function readFileBytesOrUndefined(fullPath: string): Uint8Array | undefined {
  try {
    return NodeFS.readFileSync(fullPath);
  } catch {
    return undefined;
  }
}

/**
 * Incrementally syncs `settings.json`, `keybindings.json`, `attachments/**`, and `secrets/**`
 * from `stateDir` to R2 (`${Prefix}files/**`). Unchanged files (matching `syncState.digests`)
 * are skipped with zero HTTP requests; removed files are deleted from R2 (reconciling remote
 * inventory once after restarts that skipped restore).
 */
export const syncSandboxFiles = Effect.fn("SandboxBackupSync.sync")(function* (input: {
  readonly stateDir: string;
  readonly credentials: SandboxBackupCredentials;
  readonly httpClient: HttpClient.HttpClient;
  readonly syncState: SandboxBackupSyncState;
}) {
  const prefix = filesPrefix(input.credentials);
  // Fail before any destructive DELETE if directory enumeration fails for reasons other than ENOENT.
  const localFiles = yield* Effect.try({
    try: () => collectLocalFiles(input.stateDir),
    catch: (error) =>
      new SandboxBackupSyncError({
        operation: "list",
        detail: `Failed to enumerate local state directory: ${error instanceof Error ? error.message : String(error)}`,
      }),
  });
  const presentRelPaths = new Set(localFiles.map((file) => file.relPath));

  if (!input.syncState.remoteInventoryLoaded) {
    const remoteKeys = yield* listRemoteKeys({
      httpClient: input.httpClient,
      credentials: input.credentials,
    });
    for (const objectKey of remoteKeys) {
      if (!objectKey.startsWith(prefix)) continue;
      const relPath = objectKey.slice(prefix.length);
      if (resolveSafeStatePath(input.stateDir, relPath) === undefined) continue;
      if (!input.syncState.digests.has(relPath)) {
        input.syncState.digests.set(relPath, "");
      }
    }
    input.syncState.remoteInventoryLoaded = true;
  }

  // Read, hash, and upload inside the concurrency-limited loop so memory stays bounded.
  yield* Effect.forEach(
    localFiles,
    (file) =>
      Effect.gen(function* () {
        const bytes = readFileBytesOrUndefined(file.fullPath);
        if (bytes === undefined) return;
        const digest = sha256Hex(bytes);
        if (input.syncState.digests.get(file.relPath) === digest) {
          return;
        }
        yield* executeSigned({
          httpClient: input.httpClient,
          operation: "put",
          method: "PUT",
          credentials: input.credentials,
          key: `${prefix}${file.relPath}`,
          body: bytes,
        });
        input.syncState.digests.set(file.relPath, digest);
      }),
    { concurrency: SYNC_CONCURRENCY, discard: true },
  );

  const deletedRelPaths = [...input.syncState.digests.keys()].filter(
    (relPath) => !presentRelPaths.has(relPath),
  );
  yield* Effect.forEach(
    deletedRelPaths,
    (relPath) =>
      executeSigned({
        httpClient: input.httpClient,
        operation: "delete",
        method: "DELETE",
        credentials: input.credentials,
        key: `${prefix}${relPath}`,
      }).pipe(
        Effect.andThen(
          Effect.sync(() => {
            input.syncState.digests.delete(relPath);
          }),
        ),
      ),
    { concurrency: SYNC_CONCURRENCY, discard: true },
  );
});
