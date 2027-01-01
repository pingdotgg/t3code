import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";

/** Well-known Microsoft Entra ID resource ID for Azure DevOps Services. */
export const AZURE_DEVOPS_RESOURCE_ID = "499b84ac-1321-427f-aa17-267ca6975798";

const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;
const VALUE_WRAPPER_OVERHEAD_BYTES = 256;
const REST_TIMEOUT_MS = 30_000;
const REST_CONCURRENCY = 10;
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
const MAX_TOKEN_CACHE_MS = 5 * 60_000;
const TOKEN_FAILURE_BACKOFF_MS = 5 * 60_000;
const ORG_CLI_FALLBACK_TTL_MS = 10 * 60_000;
const PR_PROJECT_ID_CACHE_CAPACITY = 1024;
const NO_REDIRECT: RequestInit = { redirect: "manual" };

const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const DIGITS_PATTERN = /^\d+$/u;
const CANONICAL_DEV_AZURE_ORG_PATTERN = /^https:\/\/dev\.azure\.com\/([a-z0-9][a-z0-9-]{0,62})$/iu;
const CANONICAL_VSTS_ORG_PATTERN = /^https:\/\/([a-z0-9][a-z0-9-]{0,62})\.visualstudio\.com$/iu;
const RECOGNIZED_REF_PREFIXES = ["refs/heads/", "refs/pull/", "refs/tags/"] as const;

const AccessTokenSchema = Schema.Struct({
  accessToken: Schema.String,
  expires_on: Schema.optional(Schema.Union([Schema.Number, Schema.String])),
  expiresOn: Schema.optional(Schema.String),
});
const decodeAccessTokenExit = Schema.decodeUnknownExit(Schema.fromJsonString(AccessTokenSchema));

const ValueArrayWrapperSchema = Schema.Struct({
  value: Schema.Array(Schema.Unknown),
});
const decodeValueArrayWrapperExit = Schema.decodeUnknownExit(
  Schema.fromJsonString(ValueArrayWrapperSchema),
);
const decodeUnknownJsonExit = Schema.decodeUnknownExit(Schema.fromJsonString(Schema.Unknown));
const encodeJsonUnknown = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export type AzureDevOpsRestReadSpec =
  | {
      readonly kind: "pr-show";
      readonly organization: string;
      readonly pullRequestId: string;
      readonly url: string;
    }
  | {
      readonly kind: "pr-policy-list";
      readonly organization: string;
      readonly pullRequestId: string;
      readonly top: number;
      readonly skip: number;
    }
  | {
      readonly kind: "pr-list";
      readonly organization: string;
      readonly project: string;
      readonly repository: string;
      readonly url: string;
    }
  | {
      readonly kind: "devops-invoke";
      readonly organization: string;
      readonly url: string;
    };

/**
 * Canonicalizes Azure DevOps Services cloud organization URLs (`https://dev.azure.com/{org}` or
 * `https://{org}.visualstudio.com`) and rejects non-canonical, credentialed, or third-party URLs.
 */
function canonicalCloudAzureDevOpsOrg(raw: string): string | null {
  // Validate the raw string before any URL normalization could erase `:443`, empty `?`/`#`, or `..`.
  const trimmed = raw.trim().replace(/\/+$/u, "");
  const devAzure = CANONICAL_DEV_AZURE_ORG_PATTERN.exec(trimmed);
  if (devAzure?.[1]) {
    return `https://dev.azure.com/${devAzure[1]}`;
  }
  const vsts = CANONICAL_VSTS_ORG_PATTERN.exec(trimmed);
  if (vsts?.[1]) {
    return `https://${vsts[1].toLowerCase()}.visualstudio.com`;
  }
  return null;
}

function normalizeOrganization(raw: string): string {
  return raw.trim().replace(/\/+$/u, "");
}

function decodeUtf8Bounded(bytes: Uint8Array, truncated: boolean): string {
  if (!truncated) return Buffer.from(bytes).toString("utf8");
  try {
    // Streaming decode drops any valid incomplete multi-byte UTF-8 sequence at the byte cap.
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    return decoder.decode(bytes, { stream: true });
  } catch {
    return Buffer.from(bytes).toString("utf8");
  }
}

/** Truncates UTF-8 text to at most `maxBytes` bytes without splitting a multi-byte character. */
export function truncateUtf8Bytes(
  text: string,
  maxBytes: number,
): { readonly stdout: string; readonly stdoutTruncated: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.byteLength <= maxBytes) {
    return { stdout: text, stdoutTruncated: false };
  }
  const bounded = maxBytes <= 0 ? Buffer.alloc(0) : bytes.subarray(0, maxBytes);
  return { stdout: decodeUtf8Bounded(bounded, true), stdoutTruncated: true };
}

const readBoundedStream = Effect.fnUntraced(function* <E>(
  stream: Stream.Stream<Uint8Array, E>,
  maxBytes: number,
  contentLength: number | null,
) {
  const chunks: Array<Uint8Array> = [];
  let bytes = 0;
  let truncated = false;
  if (maxBytes <= 0) {
    return {
      text: "",
      truncated: contentLength === null ? true : contentLength > 0,
    };
  }
  yield* stream.pipe(
    Stream.takeUntil((chunk) => {
      if (chunk.byteLength === 0) return false;
      const remaining = maxBytes - bytes;
      if (chunk.byteLength > remaining) {
        if (remaining > 0) {
          chunks.push(chunk.subarray(0, remaining));
          bytes += remaining;
        }
        truncated = true;
        return true;
      }
      chunks.push(chunk);
      bytes += chunk.byteLength;
      if (contentLength !== null && bytes >= contentLength) {
        truncated = contentLength > maxBytes;
        return true;
      }
      if (bytes >= maxBytes) {
        // Stop immediately at the byte cap when Content-Length does not confirm exact EOF.
        truncated = true;
        return true;
      }
      return false;
    }),
    Stream.runDrain,
  );
  const collected = Buffer.concat(chunks, bytes);
  return {
    text: decodeUtf8Bounded(collected, truncated),
    truncated,
  };
});

function parseCliFlags(
  args: ReadonlyArray<string>,
  startIndex: number,
  multiValueFlags: ReadonlySet<string> = new Set(),
): {
  readonly flags: Map<string, ReadonlyArray<string>>;
  readonly hasUnsupported: boolean;
} {
  const flags = new Map<string, Array<string>>();
  for (let i = startIndex; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("-")) return { flags, hasUnsupported: true };
    const eq = arg.indexOf("=");
    if (eq >= 0) {
      const name = arg.slice(0, eq);
      const value = arg.slice(eq + 1);
      const existing = flags.get(name) ?? [];
      existing.push(value);
      flags.set(name, existing);
      if (!multiValueFlags.has(name) && existing.length > 1) {
        return { flags, hasUnsupported: true };
      }
      continue;
    }
    const name = arg;
    if (multiValueFlags.has(name)) {
      const values: Array<string> = flags.get(name) ?? [];
      while (i + 1 < args.length && !args[i + 1]!.startsWith("-")) {
        i += 1;
        values.push(args[i]!);
      }
      flags.set(name, values);
      continue;
    }
    if (flags.has(name)) {
      return { flags, hasUnsupported: true };
    }
    if (i + 1 < args.length && !args[i + 1]!.startsWith("-")) {
      i += 1;
      flags.set(name, [args[i]!]);
    } else {
      flags.set(name, [""]);
    }
  }
  return { flags, hasUnsupported: false };
}

function singleFlag(
  flags: ReadonlyMap<string, ReadonlyArray<string>>,
  ...names: ReadonlyArray<string>
): { readonly conflict: boolean; readonly value: string | undefined } {
  let found: string | undefined;
  let count = 0;
  for (const name of names) {
    const values = flags.get(name);
    if (values === undefined) continue;
    count += values.length;
    if (values.length === 1) found = values[0];
  }
  if (count > 1) return { conflict: true, value: undefined };
  return { conflict: false, value: found };
}

function allFlagsAllowed(
  flags: ReadonlyMap<string, ReadonlyArray<string>>,
  allowed: ReadonlySet<string>,
): boolean {
  for (const name of flags.keys()) {
    if (!allowed.has(name)) return false;
  }
  return true;
}

function parseKeyValues(entries: ReadonlyArray<string> | undefined): Map<string, string> | null {
  const map = new Map<string, string>();
  if (entries === undefined) return map;
  for (const entry of entries) {
    const eq = entry.indexOf("=");
    if (eq <= 0) return null;
    const key = entry.slice(0, eq);
    if (map.has(key)) return null;
    map.set(key, entry.slice(eq + 1));
  }
  return map;
}

function decodeBranchFilter(raw: string): string | null {
  if (raw.startsWith("@") || raw.includes("+")) return null;
  const refPrefix = RECOGNIZED_REF_PREFIXES.find((prefix) => raw.startsWith(prefix));
  try {
    const decoded = decodeURIComponent(refPrefix === undefined ? raw : raw.slice(refPrefix.length));
    return (refPrefix ?? "refs/heads/") + decoded;
  } catch {
    return null;
  }
}

/**
 * Translates a scoped, read-only JSON `az` command into a direct Azure DevOps Services REST
 * request. Returns `null` for any command that relies on `--detect true`, `--query`, unsupported
 * filters, ambiguous flag aliases, writes, or non-canonical/on-premises organization URLs.
 */
export function parseAzureDevOpsRestRead(
  args: ReadonlyArray<string>,
): AzureDevOpsRestReadSpec | null {
  if (args.length < 3) return null;

  // 1. `repos pr show --detect false --id <id> --only-show-errors --output json --organization <org>`
  if (args[0] === "repos" && args[1] === "pr" && args[2] === "show") {
    const parsed = parseCliFlags(args, 3);
    if (parsed.hasUnsupported) return null;
    const allowed = new Set([
      "--detect",
      "--id",
      "--only-show-errors",
      "--output",
      "-o",
      "--organization",
      "--org",
    ]);
    if (!allFlagsAllowed(parsed.flags, allowed)) return null;
    const detect = singleFlag(parsed.flags, "--detect");
    const output = singleFlag(parsed.flags, "--output", "-o");
    const orgFlag = singleFlag(parsed.flags, "--organization", "--org");
    const idFlag = singleFlag(parsed.flags, "--id");
    if (detect.conflict || output.conflict || orgFlag.conflict || idFlag.conflict) return null;
    if (detect.value === "true") return null;
    if (output.value !== "json") return null;
    const org = orgFlag.value ? canonicalCloudAzureDevOpsOrg(orgFlag.value) : null;
    const id = idFlag.value;
    if (org === null || !id || !DIGITS_PATTERN.test(id)) return null;
    return {
      kind: "pr-show",
      organization: org,
      pullRequestId: id,
      url: `${org}/_apis/git/pullrequests/${id}?api-version=7.1`,
    };
  }

  // 2. `repos pr policy list --detect false --id <id> [--top N] [--skip M] --only-show-errors --output json --organization <org>`
  if (args[0] === "repos" && args[1] === "pr" && args[2] === "policy" && args[3] === "list") {
    const parsed = parseCliFlags(args, 4);
    if (parsed.hasUnsupported) return null;
    const allowed = new Set([
      "--detect",
      "--id",
      "--top",
      "--skip",
      "--only-show-errors",
      "--output",
      "-o",
      "--organization",
      "--org",
    ]);
    if (!allFlagsAllowed(parsed.flags, allowed)) return null;
    const detect = singleFlag(parsed.flags, "--detect");
    const output = singleFlag(parsed.flags, "--output", "-o");
    const orgFlag = singleFlag(parsed.flags, "--organization", "--org");
    const idFlag = singleFlag(parsed.flags, "--id");
    const topFlag = singleFlag(parsed.flags, "--top");
    const skipFlag = singleFlag(parsed.flags, "--skip");
    if (
      detect.conflict ||
      output.conflict ||
      orgFlag.conflict ||
      idFlag.conflict ||
      topFlag.conflict ||
      skipFlag.conflict
    ) {
      return null;
    }
    if (detect.value === "true") return null;
    if (output.value !== "json") return null;
    const org = orgFlag.value ? canonicalCloudAzureDevOpsOrg(orgFlag.value) : null;
    const id = idFlag.value;
    if (org === null || !id || !DIGITS_PATTERN.test(id)) return null;
    const top = topFlag.value === undefined ? 100 : Number(topFlag.value);
    const skip = skipFlag.value === undefined ? 0 : Number(skipFlag.value);
    if (!Number.isInteger(top) || top <= 0 || !Number.isInteger(skip) || skip < 0) return null;
    return {
      kind: "pr-policy-list",
      organization: org,
      pullRequestId: id,
      top,
      skip,
    };
  }

  // 3. `repos pr list` (without identity-resolving flags like --creator / --reviewer)
  if (args[0] === "repos" && args[1] === "pr" && args[2] === "list") {
    const parsed = parseCliFlags(args, 3);
    if (parsed.hasUnsupported) return null;
    const allowed = new Set([
      "--detect",
      "--organization",
      "--org",
      "--project",
      "-p",
      "--repository",
      "-r",
      "--status",
      "--source-branch",
      "--target-branch",
      "--top",
      "--skip",
      "--only-show-errors",
      "--output",
      "-o",
    ]);
    if (!allFlagsAllowed(parsed.flags, allowed)) return null;
    const detect = singleFlag(parsed.flags, "--detect");
    const output = singleFlag(parsed.flags, "--output", "-o");
    const orgFlag = singleFlag(parsed.flags, "--organization", "--org");
    const projectFlag = singleFlag(parsed.flags, "--project", "-p");
    const repoFlag = singleFlag(parsed.flags, "--repository", "-r");
    const statusFlag = singleFlag(parsed.flags, "--status");
    const sourceBranchFlag = singleFlag(parsed.flags, "--source-branch");
    const targetBranchFlag = singleFlag(parsed.flags, "--target-branch");
    const topFlag = singleFlag(parsed.flags, "--top");
    const skipFlag = singleFlag(parsed.flags, "--skip");
    if (
      detect.conflict ||
      output.conflict ||
      orgFlag.conflict ||
      projectFlag.conflict ||
      repoFlag.conflict ||
      statusFlag.conflict ||
      sourceBranchFlag.conflict ||
      targetBranchFlag.conflict ||
      topFlag.conflict ||
      skipFlag.conflict
    ) {
      return null;
    }
    if (detect.value === "true") return null;
    if (output.value !== "json") return null;
    const org = orgFlag.value ? canonicalCloudAzureDevOpsOrg(orgFlag.value) : null;
    const project = projectFlag.value;
    const repository = repoFlag.value;
    if (org === null || !project || !repository) return null;
    // Values starting with `@` ask `az` to read a file; leave those to `az`.
    if (project.startsWith("@") || repository.startsWith("@")) return null;
    const params = new URLSearchParams();
    if (statusFlag.value) params.set("searchCriteria.status", statusFlag.value);
    if (sourceBranchFlag.value) {
      const refName = decodeBranchFilter(sourceBranchFlag.value);
      if (refName === null) return null;
      params.set("searchCriteria.sourceRefName", refName);
    }
    if (targetBranchFlag.value) {
      const refName = decodeBranchFilter(targetBranchFlag.value);
      if (refName === null) return null;
      params.set("searchCriteria.targetRefName", refName);
    }
    if (topFlag.value !== undefined) {
      const top = Number(topFlag.value);
      if (!Number.isInteger(top) || top <= 0) return null;
      params.set("$top", String(top));
    }
    if (skipFlag.value !== undefined) {
      const skip = Number(skipFlag.value);
      if (!Number.isInteger(skip) || skip < 0) return null;
      params.set("$skip", String(skip));
    }
    params.set("api-version", "7.1");
    return {
      kind: "pr-list",
      organization: org,
      project,
      repository,
      url: `${org}/${encodeURIComponent(project)}/_apis/git/repositories/${encodeURIComponent(repository)}/pullrequests?${params.toString()}`,
    };
  }

  // 4. `devops invoke --area git --resource <read-only git PR subresource>`
  if (args[0] === "devops" && args[1] === "invoke") {
    const parsed = parseCliFlags(args, 2, new Set(["--route-parameters", "--query-parameters"]));
    if (parsed.hasUnsupported) return null;
    const allowed = new Set([
      "--detect",
      "--area",
      "--resource",
      "--api-version",
      "--route-parameters",
      "--query-parameters",
      "--http-method",
      "--only-show-errors",
      "--output",
      "-o",
      "--organization",
      "--org",
    ]);
    if (!allFlagsAllowed(parsed.flags, allowed)) return null;
    const detect = singleFlag(parsed.flags, "--detect");
    const output = singleFlag(parsed.flags, "--output", "-o");
    const httpMethodFlag = singleFlag(parsed.flags, "--http-method");
    const areaFlag = singleFlag(parsed.flags, "--area");
    const orgFlag = singleFlag(parsed.flags, "--organization", "--org");
    const resourceFlag = singleFlag(parsed.flags, "--resource");
    const apiVersionFlag = singleFlag(parsed.flags, "--api-version");
    if (
      detect.conflict ||
      output.conflict ||
      httpMethodFlag.conflict ||
      areaFlag.conflict ||
      orgFlag.conflict ||
      resourceFlag.conflict ||
      apiVersionFlag.conflict
    ) {
      return null;
    }
    if (detect.value === "true") return null;
    if (output.value !== "json") return null;
    if (httpMethodFlag.value !== undefined && httpMethodFlag.value.toUpperCase() !== "GET") {
      return null;
    }
    if (areaFlag.value !== "git") return null;
    const org = orgFlag.value ? canonicalCloudAzureDevOpsOrg(orgFlag.value) : null;
    const resource = resourceFlag.value;
    const apiVersion = apiVersionFlag.value ?? "7.1";
    if (org === null || !resource) return null;
    const route = parseKeyValues(parsed.flags.get("--route-parameters"));
    const query = parseKeyValues(parsed.flags.get("--query-parameters"));
    if (route === null || query === null) return null;
    const project = route.get("project");
    const repositoryId = route.get("repositoryId");
    const pullRequestId = route.get("pullRequestId");
    if (!project || !repositoryId || !pullRequestId || !DIGITS_PATTERN.test(pullRequestId)) {
      return null;
    }
    const base = `${org}/${encodeURIComponent(project)}/_apis/git/repositories/${encodeURIComponent(repositoryId)}/pullRequests/${pullRequestId}`;
    let pathSuffix: string | null = null;
    if (resource === "pullRequestThreads") {
      if (route.size !== 3) return null;
      pathSuffix = "/threads";
    } else if (resource === "pullRequestLabels") {
      if (route.size !== 3) return null;
      pathSuffix = "/labels";
    } else if (resource === "pullRequestIterations") {
      if (route.size !== 3) return null;
      pathSuffix = "/iterations";
    } else if (resource === "pullRequestIterationChanges") {
      const iterationId = route.get("iterationId");
      if (route.size !== 4 || !iterationId || !DIGITS_PATTERN.test(iterationId)) return null;
      pathSuffix = `/iterations/${iterationId}/changes`;
    }
    if (pathSuffix === null) return null;
    const params = new URLSearchParams();
    for (const [k, v] of query) params.set(k, v);
    params.set("api-version", apiVersion);
    return {
      kind: "devops-invoke",
      organization: org,
      url: `${base}${pathSuffix}?${params.toString()}`,
    };
  }

  return null;
}

function lruSet<V>(map: Map<string, V>, capacity: number, key: string, value: V) {
  map.delete(key);
  if (map.size >= capacity) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function parseTokenExpiryMs(parsed: typeof AccessTokenSchema.Type, nowMs: number): number | null {
  if (parsed.expires_on !== undefined) {
    const sec = Number(parsed.expires_on);
    if (Number.isFinite(sec) && sec > 0) return sec * 1000;
  }
  if (parsed.expiresOn !== undefined) {
    const ms = Date.parse(parsed.expiresOn);
    if (Number.isFinite(ms)) return ms;
  }
  // Conservative default when the CLI omits expiry metadata.
  return nowMs + MAX_TOKEN_CACHE_MS;
}

function extractProjectIds(rawJson: string): ReadonlyArray<{
  readonly pullRequestId?: string;
  readonly projectName?: string;
  readonly projectId: string;
}> {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    const rows: ReadonlyArray<unknown> = Array.isArray(parsed) ? parsed : [parsed];
    const found: Array<{
      readonly pullRequestId?: string;
      readonly projectName?: string;
      readonly projectId: string;
    }> = [];
    for (const row of rows) {
      if (typeof row !== "object" || row === null) continue;
      const rec = row as Record<string, unknown>;
      const repo = rec.repository;
      if (typeof repo !== "object" || repo === null) continue;
      const project = (repo as Record<string, unknown>).project;
      if (typeof project !== "object" || project === null) continue;
      const projectId = (project as Record<string, unknown>).id;
      const projectName = (project as Record<string, unknown>).name;
      if (typeof projectId !== "string" || !UUID_PATTERN.test(projectId)) continue;
      const prId = rec.pullRequestId;
      found.push({
        ...(typeof prId === "number" && Number.isInteger(prId)
          ? { pullRequestId: String(prId) }
          : {}),
        ...(typeof projectName === "string" && projectName.length > 0 ? { projectName } : {}),
        projectId,
      });
    }
    return found;
  } catch {
    return [];
  }
}

export interface AzureDevOpsRestClient {
  readonly tryRead: (input: {
    readonly args: ReadonlyArray<string>;
    readonly maxOutputBytes?: number;
    readonly timeoutMs?: number;
  }) => Effect.Effect<SourceControlHost.SourceControlProcessOutput | null>;
  /** Records a project GUID learned from any PR JSON (REST or CLI) so policy reads can use REST. */
  readonly rememberProjectIdsFromJson: (organization: string, rawJson: string) => void;
  /** Whether a policy list read for `(organization, pullRequestId)` already has a cached project GUID. */
  readonly hasProjectIdForPullRequest: (organization: string, pullRequestId: string) => boolean;
  /**
   * Whether callers should wait for `pr show` to populate the per-PR project GUID before reading
   * policies (true only when REST is usable for this org and the GUID is not cached yet).
   */
  readonly shouldWaitForProjectId: (
    organization: string,
    pullRequestId: string,
  ) => Effect.Effect<boolean>;
  /** Clears any cached Entra access token (for example, after an account switch). */
  readonly invalidateToken: () => void;
  /** Whether REST currently has usable credentials (PAT env var or an active cached Entra token). */
  readonly hasActiveCredentials: () => boolean;
}

export const makeAzureDevOpsRestClient = Effect.fnUntraced(function* (deps: {
  readonly httpClient: HttpClient.HttpClient;
  readonly fetchEntraTokenJson: Effect.Effect<string | null>;
  readonly readEnvPat: Effect.Effect<string | null>;
  readonly readAzureConfigDir?: Effect.Effect<string>;
  readonly hasStaticPat?: () => boolean;
}): Effect.fn.Return<AzureDevOpsRestClient> {
  const client = HttpClient.withScope(deps.httpClient);
  const clock = yield* Clock.Clock;
  const requestSlots = yield* Semaphore.make(REST_CONCURRENCY);
  const tokenLock = yield* Semaphore.make(1);

  let nextTokenGeneration = 0;
  let invalidationEpoch = 0;
  let cachedToken: {
    readonly token: string;
    readonly generation: number;
    readonly epoch: number;
    readonly expiresAtMs: number;
    readonly refreshAtMs: number;
    readonly configDir: string;
  } | null = null;
  let tokenFailureBackoffUntilMs = 0;
  let lastFailedRefreshGeneration = -1;
  const cliOnlyOrgUntilMs = new Map<string, number>();
  const projectIdByOrgPr = new Map<string, string>();

  const invalidateToken = () => {
    invalidationEpoch += 1;
    cachedToken = null;
    tokenFailureBackoffUntilMs = 0;
    lastFailedRefreshGeneration = -1;
  };

  const hasActiveCredentials = () =>
    (deps.hasStaticPat?.() ?? false) ||
    (cachedToken !== null && clock.currentTimeMillisUnsafe() < cachedToken.expiresAtMs);

  const rememberProjectIdsFromJson = (organization: string, rawJson: string) => {
    const org = (
      canonicalCloudAzureDevOpsOrg(organization) ?? normalizeOrganization(organization)
    ).toLowerCase();
    for (const entry of extractProjectIds(rawJson)) {
      if (entry.pullRequestId !== undefined) {
        lruSet(
          projectIdByOrgPr,
          PR_PROJECT_ID_CACHE_CAPACITY,
          `${org}\0${entry.pullRequestId}`,
          entry.projectId,
        );
      }
    }
  };

  const hasProjectIdForPullRequest = (organization: string, pullRequestId: string): boolean => {
    const org = (
      canonicalCloudAzureDevOpsOrg(organization) ?? normalizeOrganization(organization)
    ).toLowerCase();
    return projectIdByOrgPr.has(`${org}\0${pullRequestId}`);
  };

  const shouldWaitForProjectId: AzureDevOpsRestClient["shouldWaitForProjectId"] = Effect.fnUntraced(
    function* (organization: string, pullRequestId: string) {
      const org = canonicalCloudAzureDevOpsOrg(organization);
      if (org === null) return false;
      if (hasProjectIdForPullRequest(org, pullRequestId)) return false;
      const envPat = yield* deps.readEnvPat.pipe(Effect.orElseSucceed(() => null));
      const hasPat = envPat !== null && envPat.length > 0;
      const now = yield* Clock.currentTimeMillis;
      if (!hasPat && cachedToken === null && now < tokenFailureBackoffUntilMs) return false;
      const orgKey = `${org.toLowerCase()}\0${hasPat ? "pat" : "entra"}`;
      return (cliOnlyOrgUntilMs.get(orgKey) ?? 0) <= now;
    },
  );

  const resolveProjectId = (organization: string, pullRequestId: string): string | null => {
    const org = (
      canonicalCloudAzureDevOpsOrg(organization) ?? normalizeOrganization(organization)
    ).toLowerCase();
    return projectIdByOrgPr.get(`${org}\0${pullRequestId}`) ?? null;
  };

  const readConfigDir = deps.readAzureConfigDir ?? Effect.succeed("");

  const acquireEntraToken = (rejectedGeneration?: number) =>
    tokenLock.withPermits(1)(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const configDir = yield* readConfigDir.pipe(Effect.orElseSucceed(() => ""));
        if (cachedToken !== null && cachedToken.configDir !== configDir) {
          invalidateToken();
        }
        // Single-flight: if another fiber already refreshed past `rejectedGeneration`, reuse it.
        if (
          cachedToken !== null &&
          now < cachedToken.refreshAtMs &&
          now < cachedToken.expiresAtMs &&
          (rejectedGeneration === undefined || cachedToken.generation > rejectedGeneration)
        ) {
          return {
            token: cachedToken.token,
            generation: cachedToken.generation,
            epoch: cachedToken.epoch,
            expiresAtMs: cachedToken.expiresAtMs,
            configDir: cachedToken.configDir,
          };
        }
        if (
          now < tokenFailureBackoffUntilMs &&
          (rejectedGeneration === undefined || rejectedGeneration <= lastFailedRefreshGeneration)
        ) {
          return null;
        }
        const epochBeforeFetch = invalidationEpoch;
        const raw = yield* deps.fetchEntraTokenJson.pipe(Effect.orElseSucceed(() => null));
        const afterFetchNow = yield* Clock.currentTimeMillis;
        const configDirAfterFetch = yield* readConfigDir.pipe(Effect.orElseSucceed(() => ""));
        // If the account or config dir changed while fetching, never cache or return the stale token.
        if (invalidationEpoch !== epochBeforeFetch || configDirAfterFetch !== configDir) {
          return null;
        }
        if (raw === null || raw.trim().length === 0) {
          cachedToken = null;
          tokenFailureBackoffUntilMs = afterFetchNow + TOKEN_FAILURE_BACKOFF_MS;
          lastFailedRefreshGeneration = Math.max(
            lastFailedRefreshGeneration,
            rejectedGeneration ?? nextTokenGeneration,
          );
          return null;
        }
        const decoded = decodeAccessTokenExit(raw.trim());
        if (Exit.isFailure(decoded) || decoded.value.accessToken.length === 0) {
          cachedToken = null;
          tokenFailureBackoffUntilMs = afterFetchNow + TOKEN_FAILURE_BACKOFF_MS;
          lastFailedRefreshGeneration = Math.max(
            lastFailedRefreshGeneration,
            rejectedGeneration ?? nextTokenGeneration,
          );
          return null;
        }
        const parsed = decoded.value;
        const expiresMs = parseTokenExpiryMs(parsed, afterFetchNow);
        if (expiresMs === null || expiresMs <= afterFetchNow) {
          cachedToken = null;
          tokenFailureBackoffUntilMs = afterFetchNow + TOKEN_FAILURE_BACKOFF_MS;
          lastFailedRefreshGeneration = Math.max(
            lastFailedRefreshGeneration,
            rejectedGeneration ?? nextTokenGeneration,
          );
          return null;
        }
        nextTokenGeneration += 1;
        const generation = nextTokenGeneration;
        const refreshAtMs = Math.min(
          expiresMs,
          afterFetchNow + MAX_TOKEN_CACHE_MS,
          Math.max(afterFetchNow + 10_000, expiresMs - TOKEN_REFRESH_MARGIN_MS),
        );
        cachedToken = {
          token: parsed.accessToken,
          generation,
          epoch: epochBeforeFetch,
          expiresAtMs: expiresMs,
          refreshAtMs,
          configDir,
        };
        tokenFailureBackoffUntilMs = 0;
        lastFailedRefreshGeneration = -1;
        return {
          token: parsed.accessToken,
          generation,
          epoch: epochBeforeFetch,
          expiresAtMs: expiresMs,
          configDir,
        };
      }),
    );

  const executeHttpGet = (input: {
    readonly url: string;
    readonly authHeader: string;
    readonly timeoutMs: number;
    readonly maxBodyBytes: number;
    readonly tokenValidation?: {
      readonly expiresAtMs: number;
      readonly epoch: number;
      readonly configDir: string;
    };
  }) =>
    requestSlots.withPermits(1)(
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (input.tokenValidation !== undefined) {
            const nowBeforeSend = yield* Clock.currentTimeMillis;
            const currentConfigDir = yield* readConfigDir.pipe(Effect.orElseSucceed(() => ""));
            if (
              nowBeforeSend >= input.tokenValidation.expiresAtMs ||
              invalidationEpoch !== input.tokenValidation.epoch ||
              currentConfigDir !== input.tokenValidation.configDir
            ) {
              return "stale-before-send" as const;
            }
          }
          const fiber = yield* Effect.forkDetach(
            Effect.scoped(
              Effect.gen(function* () {
                const req = HttpClientRequest.get(input.url).pipe(
                  HttpClientRequest.accept("application/json"),
                  HttpClientRequest.setHeader("authorization", input.authHeader),
                );
                const response = yield* client
                  .execute(req)
                  .pipe(Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECT));
                const status = response.status;
                const contentType = response.headers["content-type"] ?? "";
                if (status !== 200 || !contentType.toLowerCase().includes("json")) {
                  return { status, contentType, body: "", truncated: false };
                }
                // Only trust Content-Length as decompressed size when Content-Encoding is identity/absent.
                const encoding = response.headers["content-encoding"]?.trim().toLowerCase();
                const rawLength = response.headers["content-length"];
                const contentLength =
                  (!encoding || encoding === "identity") &&
                  rawLength !== undefined &&
                  DIGITS_PATTERN.test(rawLength.trim())
                    ? Number(rawLength.trim())
                    : null;
                const collected = yield* readBoundedStream(
                  response.stream,
                  input.maxBodyBytes,
                  contentLength,
                );
                return {
                  status,
                  contentType,
                  body: collected.text,
                  truncated: collected.truncated,
                };
              }),
            ).pipe(Effect.orElseSucceed(() => null)),
          );
          const raced = yield* restore(
            Fiber.join(fiber).pipe(Effect.timeoutOption(input.timeoutMs)),
          ).pipe(
            Effect.onInterrupt(() => Effect.forkDetach(Fiber.interrupt(fiber)).pipe(Effect.asVoid)),
          );
          if (Option.isNone(raced)) {
            // Detach cancellation so a stalled stream.cancel() cannot hold the semaphore permit.
            yield* Effect.forkDetach(Fiber.interrupt(fiber));
            return null;
          }
          return raced.value;
        }),
      ),
    );

  const makeOutput = (
    stdout: string,
    stdoutTruncated: boolean,
  ): SourceControlHost.SourceControlProcessOutput => ({
    exitCode: ChildProcessSpawner.ExitCode(0),
    stdout,
    stderr: "",
    stdoutTruncated,
    stderrTruncated: false,
  });

  const tryRead: AzureDevOpsRestClient["tryRead"] = Effect.fn("AzureDevOpsRest.tryRead")(
    function* (input) {
      const spec = parseAzureDevOpsRestRead(input.args);
      if (spec === null) return null;

      const envPat = yield* deps.readEnvPat.pipe(Effect.orElseSucceed(() => null));
      const hasPat = envPat !== null && envPat.length > 0;

      const orgKey = `${spec.organization.toLowerCase()}\0${hasPat ? "pat" : "entra"}`;
      const now = yield* Clock.currentTimeMillis;
      if ((cliOnlyOrgUntilMs.get(orgKey) ?? 0) > now) return null;

      let url: string;
      let unwrapValue = false;
      if (spec.kind === "pr-policy-list") {
        const projectId = resolveProjectId(spec.organization, spec.pullRequestId);
        if (projectId === null) return null;
        const artifactId = encodeURIComponent(
          `vstfs:///CodeReview/CodeReviewId/${projectId}/${spec.pullRequestId}`,
        );
        url = `${spec.organization}/${encodeURIComponent(projectId)}/_apis/policy/evaluations?artifactId=${artifactId}&$top=${spec.top}&$skip=${spec.skip}&api-version=7.1-preview.1`;
        unwrapValue = true;
      } else if (spec.kind === "pr-list") {
        url = spec.url;
        unwrapValue = true;
      } else {
        url = spec.url;
      }

      const maxOutputBytes = input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
      const maxBodyBytes = unwrapValue
        ? maxOutputBytes + VALUE_WRAPPER_OVERHEAD_BYTES
        : maxOutputBytes;
      const timeoutMs = Math.min(input.timeoutMs ?? REST_TIMEOUT_MS, REST_TIMEOUT_MS);

      let usedEntra:
        | {
            readonly token: string;
            readonly generation: number;
            readonly epoch: number;
            readonly expiresAtMs: number;
            readonly configDir: string;
          }
        | undefined;
      let authHeader: string;
      if (hasPat) {
        authHeader = `Basic ${Buffer.from(`:${envPat}`, "utf8").toString("base64")}`;
      } else {
        const acquired = yield* acquireEntraToken();
        if (acquired === null) return null;
        usedEntra = acquired;
        authHeader = `Bearer ${acquired.token}`;
      }

      const validationFor = (entra: NonNullable<typeof usedEntra>) => ({
        expiresAtMs: entra.expiresAtMs,
        epoch: entra.epoch,
        configDir: entra.configDir,
      });

      let response = yield* executeHttpGet({
        url,
        authHeader,
        timeoutMs,
        maxBodyBytes,
        ...(usedEntra === undefined ? {} : { tokenValidation: validationFor(usedEntra) }),
      });

      // If the token expired or was invalidated while queued for an HTTP permit, refresh once before sending.
      if (response === "stale-before-send" && usedEntra !== undefined) {
        const refreshed = yield* acquireEntraToken(usedEntra.generation);
        if (refreshed === null) return null;
        usedEntra = refreshed;
        response = yield* executeHttpGet({
          url,
          authHeader: `Bearer ${refreshed.token}`,
          timeoutMs,
          maxBodyBytes,
          tokenValidation: validationFor(refreshed),
        });
      }
      if (response === null || response === "stale-before-send") return null;

      // On 401 with an Entra token, refresh once single-flight in case the token was revoked early.
      if (response.status === 401 && usedEntra !== undefined) {
        const refreshed = yield* acquireEntraToken(usedEntra.generation);
        if (refreshed !== null && refreshed.token !== usedEntra.token) {
          response = yield* executeHttpGet({
            url,
            authHeader: `Bearer ${refreshed.token}`,
            timeoutMs,
            maxBodyBytes,
            tokenValidation: validationFor(refreshed),
          });
          if (response === null || response === "stale-before-send") return null;
        }
      }

      // 203 (Azure sign-in HTML page), 401, or 403 means this org's auth belongs to `az` CLI
      // (e.g. a PAT stored via `az devops login` for another tenant). Back off and fall back.
      if (
        response.status === 203 ||
        response.status === 401 ||
        response.status === 403 ||
        (response.status === 200 && !response.contentType.toLowerCase().includes("json"))
      ) {
        cliOnlyOrgUntilMs.set(orgKey, (yield* Clock.currentTimeMillis) + ORG_CLI_FALLBACK_TTL_MS);
        return null;
      }

      // Non-200 (404, 429, 5xx) falls back to `az` CLI for authoritative error classification.
      if (response.status !== 200) return null;

      if (unwrapValue) {
        if (response.truncated) {
          const capped = truncateUtf8Bytes(response.body, maxOutputBytes);
          return makeOutput(capped.stdout, true);
        }
        const wrapped = decodeValueArrayWrapperExit(response.body);
        if (Exit.isFailure(wrapped)) return null;
        const unwrapped = encodeJsonUnknown(wrapped.value.value);
        if (spec.kind === "pr-list") {
          rememberProjectIdsFromJson(spec.organization, unwrapped);
        }
        const capped = truncateUtf8Bytes(unwrapped, maxOutputBytes);
        return makeOutput(capped.stdout, capped.stdoutTruncated);
      }

      if (response.truncated) {
        return makeOutput(response.body, true);
      }
      if (Exit.isFailure(decodeUnknownJsonExit(response.body))) return null;
      if (spec.kind === "pr-show") {
        rememberProjectIdsFromJson(spec.organization, response.body);
      }
      return makeOutput(response.body, false);
    },
  );

  return {
    tryRead,
    rememberProjectIdsFromJson,
    hasProjectIdForPullRequest,
    shouldWaitForProjectId,
    invalidateToken,
    hasActiveCredentials,
  };
});
