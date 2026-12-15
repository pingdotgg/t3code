// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Local SSO inspection uses Node paths and formats or parses local credential timestamps outside Effect.
import * as NodePath from "node:path";

import {
  buildAugmentedNodeEnv,
  findBrowserSsoLoginScript,
  findCliExecutable,
  findModernNodeExecutable,
  inspectMtssoOfficial,
  probeCallbackPort,
  resolveMeituanSsoDeps,
  resolveOidcSdkInstallation,
  splitPathList,
  type MeituanSsoDeps,
  type OidcSdkInstallation,
  type ResolvedMeituanSsoDeps,
  type SsoCommandResult,
} from "./meituanSsoEnv.ts";
import {
  decodeJwtExpirySeconds,
  extractMisFromToken,
  redactSensitiveText,
  safeMis,
  sanitizeStructuredValue,
} from "./meituanSsoRedaction.ts";

export type SsoStatusTarget =
  | "all"
  | "plus"
  | "talos"
  | "mtcurl"
  | "cargo"
  | "ones2"
  | "catpaw"
  | "oidc_root";
export type SsoStatusTool = Exclude<SsoStatusTarget, "all">;
export type SsoRefreshTarget = "plus" | "talos" | "mtcurl" | "ones2" | "cargo" | "all";
export type SsoRefreshTargetName = Exclude<SsoRefreshTarget, "all">;
export type SsoCredentialState =
  | "valid"
  | "refreshable"
  | "expired"
  | "missing"
  | "unreadable"
  | "unknown";

export interface MeituanSsoContext {
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir: string;
  readonly platform: NodeJS.Platform;
  readonly deps?: MeituanSsoDeps | undefined;
}

export interface SsoToolStatusEntry {
  readonly target: SsoStatusTool;
  readonly status: SsoCredentialState;
  readonly source?: string | undefined;
  readonly mis?: string | null | undefined;
  readonly expires_at?: string | null | undefined;
  readonly session_expires_at?: string | null | undefined;
  readonly remaining_seconds?: number | null | undefined;
  readonly has_refresh_token?: boolean | undefined;
  readonly refreshable?: boolean | undefined;
  readonly auth_method?: string | null | undefined;
  readonly environment?: string | null | undefined;
  readonly operator?: string | null | undefined;
  readonly updated_at?: string | null | undefined;
  readonly logged_in?: boolean | undefined;
  readonly machine_secrets_present?: boolean | undefined;
  readonly mep_token_expires_at?: string | null | undefined;
  readonly mep_token_valid?: boolean | undefined;
  readonly note?: string | undefined;
  readonly error?: string | undefined;
}

export interface SsoStatusSummary {
  readonly total: number;
  readonly valid: number;
  readonly refreshable: number;
  readonly expired: number;
  readonly missing: number;
  readonly unreadable: number;
  readonly unknown: number;
}

export interface SsoStatusResult {
  readonly checked_at: string;
  readonly mis: string | null;
  readonly summary: SsoStatusSummary;
  readonly tools: ReadonlyArray<SsoToolStatusEntry>;
}

const STATUS_TOOL_ORDER: ReadonlyArray<SsoStatusTool> = [
  "plus",
  "talos",
  "mtcurl",
  "cargo",
  "ones2",
  "catpaw",
  "oidc_root",
];

const PORT_USERS: Readonly<Record<number, string>> = {
  8080: "plus-cli / ones2",
  9152: "sso-oidc / mtcurl / T3 OIDC",
  27890: "cargo-cli",
};

const DEFAULT_DOCTOR_PORTS: ReadonlyArray<number> = [8080, 9152, 27890];

interface JsonFileRead {
  readonly kind: "missing" | "ok" | "unreadable";
  readonly value?: Record<string, unknown> | undefined;
  readonly error?: string | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readJsonFile(path: string, fs: ResolvedMeituanSsoDeps["fs"]): JsonFileRead {
  if (!fs.exists(path)) return { kind: "missing" };
  const text = fs.readText(path);
  if (text === null) return { kind: "unreadable", error: "file could not be read" };
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) return { kind: "unreadable", error: "unexpected JSON shape" };
    return { kind: "ok", value: parsed };
  } catch {
    return { kind: "unreadable", error: "invalid JSON" };
  }
}

function epochSeconds(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return value > 1e11 ? value / 1000 : value;
}

function isoFromSeconds(seconds: number | null): string | null {
  if (seconds === null || !Number.isFinite(seconds)) return null;
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function isoFromMs(ms: number): string {
  return new Date(ms).toISOString();
}

function remainingSeconds(seconds: number | null, nowSeconds: number): number | null {
  return seconds === null ? null : Math.floor(seconds - nowSeconds);
}

function parseLocalDateTime(value: string): number | null {
  const match = /^(?:(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?)$/.exec(
    value.trim(),
  );
  if (match !== null) {
    const [, year, month, day, hour, minute, second] = match;
    const date = new Date(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour),
      Number(minute),
      Number(second),
    );
    return Number.isNaN(date.getTime()) ? null : Math.floor(date.getTime() / 1000);
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
}

function jwtExpiry(token: string | null): number | null {
  if (token === null) return null;
  return decodeJwtExpirySeconds(token).exp;
}

function statusPlus(
  context: MeituanSsoContext,
  nowSeconds: number,
  deps: ResolvedMeituanSsoDeps,
): SsoToolStatusEntry {
  const baseDir =
    context.env.PLUS_CLI_CONFIG_DIR?.trim() ||
    NodePath.join(context.homeDir, ".config", "plus-cli");
  const file = NodePath.join(baseDir, "config.json");
  const read = readJsonFile(file, deps.fs);
  if (read.kind === "missing") return { target: "plus", status: "missing", source: file };
  if (read.kind === "unreadable" || read.value === undefined) {
    return {
      target: "plus",
      status: "unreadable",
      source: file,
      error: read.error ?? "invalid JSON",
    };
  }
  const config = read.value;
  const token = asNonEmptyString(config.token);
  const hasRefreshToken = asNonEmptyString(config.refreshToken) !== null;
  const updatedAt = epochSeconds(config.updated_at);
  const explicitExpiresAt = epochSeconds(config.expiresAt);
  const expiresAt = explicitExpiresAt ?? (updatedAt === null ? null : updatedAt + 12 * 3600);
  const operator = safeMis(config.operator) ?? safeMis(config.user_mis_id);
  const mis = (token === null ? null : extractMisFromToken(token)) ?? operator;
  const refreshable = hasRefreshToken;
  let status: SsoCredentialState;
  let note: string | undefined;
  if (token === null) {
    status = hasRefreshToken ? "refreshable" : "missing";
    note = hasRefreshToken ? "access token missing; refresh token present" : "access token missing";
  } else if (expiresAt === null) {
    status = "unknown";
  } else if (expiresAt > nowSeconds) {
    status = "valid";
  } else {
    status = hasRefreshToken ? "refreshable" : "expired";
  }
  if (token !== null && explicitExpiresAt === null && updatedAt !== null) {
    note = "expires_at estimated from updated_at + 12h";
  }
  return {
    target: "plus",
    status,
    source: file,
    mis,
    expires_at: isoFromSeconds(expiresAt),
    remaining_seconds: remainingSeconds(expiresAt, nowSeconds),
    has_refresh_token: hasRefreshToken,
    refreshable,
    auth_method: asNonEmptyString(config.auth_method),
    environment: asNonEmptyString(config.environment),
    operator,
    updated_at: isoFromSeconds(updatedAt),
    ...(note === undefined ? {} : { note }),
  };
}

function statusTalos(
  context: MeituanSsoContext,
  nowSeconds: number,
  deps: ResolvedMeituanSsoDeps,
): SsoToolStatusEntry {
  const dir = NodePath.join(context.homeDir, ".config", "talos-cli-nodejs");
  const configFile = NodePath.join(dir, "config.json");
  const tokenFile = NodePath.join(dir, "sso-token.json");
  const configRead = readJsonFile(configFile, deps.fs);
  const tokenRead = readJsonFile(tokenFile, deps.fs);
  if (configRead.kind === "missing" && tokenRead.kind === "missing") {
    return { target: "talos", status: "missing", source: configFile };
  }
  if (configRead.kind === "unreadable") {
    return {
      target: "talos",
      status: "unreadable",
      source: configFile,
      error: configRead.error ?? "invalid JSON",
    };
  }
  if (tokenRead.kind === "unreadable") {
    return {
      target: "talos",
      status: "unreadable",
      source: tokenFile,
      error: tokenRead.error ?? "invalid JSON",
    };
  }
  const config = configRead.kind === "ok" ? configRead.value : undefined;
  const ssoToken = tokenRead.kind === "ok" ? tokenRead.value : undefined;
  const ssoTokens = asRecord(config?.ssoTokens);
  const plus = asRecord(ssoTokens?.plus);
  const accessToken =
    asNonEmptyString(plus?.accessToken) ?? asNonEmptyString(ssoToken?.access_token);
  const refreshToken =
    asNonEmptyString(plus?.refreshToken) ?? asNonEmptyString(ssoToken?.refresh_token);
  const hasRefreshToken = refreshToken !== null;
  const expiresAt = epochSeconds(plus?.expiresAt);
  const sessionExpiresAt = jwtExpiry(asNonEmptyString(ssoToken?.token_exchange_attestation));
  const modifiedAt = epochSeconds(ssoToken?.modified_at);
  const mis = accessToken === null ? null : extractMisFromToken(accessToken);
  const sessionValid = sessionExpiresAt !== null && sessionExpiresAt > nowSeconds;
  const refreshable = hasRefreshToken || sessionValid;
  let status: SsoCredentialState;
  if (accessToken === null) {
    status = refreshable ? "refreshable" : "missing";
  } else if (expiresAt !== null) {
    if (expiresAt > nowSeconds) status = "valid";
    else status = refreshable ? "refreshable" : "expired";
  } else if (sessionExpiresAt !== null) {
    if (sessionExpiresAt > nowSeconds) status = "valid";
    else status = hasRefreshToken ? "refreshable" : "expired";
  } else {
    status = "unknown";
  }
  const note =
    status === "refreshable" && accessToken !== null
      ? "access token expired; refresh token or attestation is still valid"
      : undefined;
  return {
    target: "talos",
    status,
    source: configRead.kind === "ok" ? configFile : tokenFile,
    mis,
    expires_at: isoFromSeconds(expiresAt),
    session_expires_at: isoFromSeconds(sessionExpiresAt),
    remaining_seconds: remainingSeconds(expiresAt, nowSeconds),
    has_refresh_token: hasRefreshToken,
    refreshable,
    operator: safeMis(plus?.operator) ?? safeMis(ssoToken?.operator),
    updated_at: isoFromSeconds(modifiedAt),
    ...(note === undefined ? {} : { note }),
  };
}

function extractJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  const tryParse = (candidate: string): Record<string, unknown> | null => {
    try {
      const parsed: unknown = JSON.parse(candidate);
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };
  const direct = tryParse(trimmed);
  if (direct !== null) return direct;
  for (const line of trimmed.split(/\r?\n/).reverse()) {
    const parsed = tryParse(line.trim());
    if (parsed !== null) return parsed;
  }
  return null;
}

async function statusMtcURL(
  context: MeituanSsoContext,
  nowSeconds: number,
  deps: ResolvedMeituanSsoDeps,
): Promise<SsoToolStatusEntry> {
  const localConfigFile = NodePath.join(context.homeDir, ".meituan_local_config.json");
  const localRead = readJsonFile(localConfigFile, deps.fs);
  const localMis = localRead.kind === "ok" ? safeMis(asRecord(localRead.value?.user)?.mis) : null;
  const machineSecretsPresent = deps.fs.exists(
    NodePath.join(context.homeDir, ".meituan_sso", "oidc_secrets.machine.dat"),
  );
  const mtcurlPath = findCliExecutable("mtcurl", context.env, context.homeDir, context.deps);
  if (mtcurlPath === null) {
    return {
      target: "mtcurl",
      status: "missing",
      source: "mtcurl",
      mis: localMis,
      machine_secrets_present: machineSecretsPresent,
      logged_in: false,
      note: "mtcurl CLI not found",
    };
  }
  const sdkInfo = resolveOidcSdkInstallation({
    env: context.env,
    homeDir: context.homeDir,
    deps: context.deps,
  });
  const childEnv = buildAugmentedNodeEnv(context.env, context.homeDir, sdkInfo, context.deps);
  let result: SsoCommandResult;
  try {
    result = await deps.runCommand({
      command: mtcurlPath,
      args: ["--auth-status", "--non-interactive", "--format", "json"],
      env: childEnv,
      timeoutMs: 5000,
      maxOutputBytes: 32 * 1024,
    });
  } catch (error) {
    return {
      target: "mtcurl",
      status: "unknown",
      source: mtcurlPath,
      mis: localMis,
      machine_secrets_present: machineSecretsPresent,
      logged_in: false,
      error: redactSensitiveText(error instanceof Error ? error.message : String(error), 300),
    };
  }
  if (result.timedOut || result.exitCode !== 0) {
    return {
      target: "mtcurl",
      status: "unknown",
      source: mtcurlPath,
      mis: localMis,
      machine_secrets_present: machineSecretsPresent,
      logged_in: false,
      error: redactSensitiveText(
        result.timedOut
          ? "mtcurl --auth-status timed out"
          : (result.stderr || result.error || `mtcurl exited with code ${result.exitCode}`).trim(),
        300,
      ),
    };
  }
  const parsed = extractJsonObject(result.stdout);
  if (parsed === null) {
    return {
      target: "mtcurl",
      status: "unknown",
      source: mtcurlPath,
      mis: localMis,
      machine_secrets_present: machineSecretsPresent,
      logged_in: false,
      error: "mtcurl --auth-status returned invalid JSON",
    };
  }
  const loggedIn = parsed.logged_in === true;
  const environment = asNonEmptyString(parsed.environment);
  const rawExpiresAt = parsed.expires_at;
  const expiresAt =
    typeof rawExpiresAt === "string"
      ? parseLocalDateTime(rawExpiresAt)
      : epochSeconds(rawExpiresAt);
  let status: SsoCredentialState;
  if (!loggedIn) status = "expired";
  else if (expiresAt === null) status = "unknown";
  else status = expiresAt > nowSeconds ? "valid" : "expired";
  return {
    target: "mtcurl",
    status,
    source: mtcurlPath,
    mis: localMis,
    environment,
    logged_in: loggedIn,
    expires_at: isoFromSeconds(expiresAt),
    remaining_seconds: remainingSeconds(expiresAt, nowSeconds),
    machine_secrets_present: machineSecretsPresent,
    ...(loggedIn ? {} : { note: "mtcurl reports not logged in" }),
  };
}

function statusCargo(
  context: MeituanSsoContext,
  nowSeconds: number,
  deps: ResolvedMeituanSsoDeps,
): SsoToolStatusEntry {
  const file =
    context.platform === "darwin"
      ? NodePath.join(context.homeDir, "Library", "Preferences", "cargo-cli-nodejs", "config.json")
      : NodePath.join(context.homeDir, ".config", "cargo-cli-nodejs", "config.json");
  const read = readJsonFile(file, deps.fs);
  if (read.kind === "missing") return { target: "cargo", status: "missing", source: file };
  if (read.kind === "unreadable" || read.value === undefined) {
    return {
      target: "cargo",
      status: "unreadable",
      source: file,
      error: read.error ?? "invalid JSON",
    };
  }
  const ssoTokens = asRecord(read.value.ssoTokens);
  const accessToken = asNonEmptyString(ssoTokens?.access_token);
  const refreshToken = asNonEmptyString(ssoTokens?.refresh_token);
  const hasRefreshToken = refreshToken !== null;
  const attestation = asNonEmptyString(ssoTokens?.token_exchange_attestation);
  const sessionExpiresAt = jwtExpiry(attestation);
  const modifiedAt = epochSeconds(ssoTokens?.modified_at);
  const estimatedExpiresAt = modifiedAt === null ? null : modifiedAt + 8 * 3600;
  const operator = safeMis(read.value.operator);
  const mis = (accessToken === null ? null : extractMisFromToken(accessToken)) ?? operator;
  const sessionValid = sessionExpiresAt !== null && sessionExpiresAt > nowSeconds;
  const refreshable = sessionValid || (sessionExpiresAt === null && hasRefreshToken);
  let status: SsoCredentialState;
  if (accessToken === null) {
    status = refreshable ? "refreshable" : "missing";
  } else if (estimatedExpiresAt === null) {
    status = "unknown";
  } else if (estimatedExpiresAt > nowSeconds) {
    status = "valid";
  } else {
    status = refreshable ? "refreshable" : "expired";
  }
  const note =
    estimatedExpiresAt === null ? undefined : "expires_at estimated from modified_at + 8h";
  return {
    target: "cargo",
    status,
    source: file,
    mis,
    operator,
    expires_at: isoFromSeconds(estimatedExpiresAt),
    session_expires_at: isoFromSeconds(sessionExpiresAt),
    remaining_seconds: remainingSeconds(estimatedExpiresAt, nowSeconds),
    has_refresh_token: hasRefreshToken,
    refreshable,
    updated_at: isoFromSeconds(modifiedAt),
    ...(note === undefined ? {} : { note }),
  };
}

function statusOnes2(
  context: MeituanSsoContext,
  nowSeconds: number,
  deps: ResolvedMeituanSsoDeps,
): SsoToolStatusEntry {
  const file =
    context.platform === "darwin"
      ? NodePath.join(
          context.homeDir,
          "Library",
          "Preferences",
          "mep-ones-cli-nodejs",
          "config.json",
        )
      : NodePath.join(context.homeDir, ".config", "mep-ones-cli-nodejs", "config.json");
  const read = readJsonFile(file, deps.fs);
  if (read.kind === "missing") return { target: "ones2", status: "missing", source: file };
  if (read.kind === "unreadable" || read.value === undefined) {
    return {
      target: "ones2",
      status: "unreadable",
      source: file,
      error: read.error ?? "invalid JSON",
    };
  }
  const config = read.value;
  const accessToken = asNonEmptyString(config.accessToken);
  const refreshToken = asNonEmptyString(config.refreshToken);
  const hasRefreshToken = refreshToken !== null;
  const updatedAt = epochSeconds(config.ssoTokenUpdatedAt);
  const expiresAt = updatedAt === null ? null : updatedAt + 8 * 3600;
  const refreshWindowEndsAt = updatedAt === null ? null : updatedAt + 72 * 3600;
  const oidcSession = asRecord(config.oidcSession);
  const tokens = asRecord(oidcSession?.tokens);
  const sessionExpiresAt = jwtExpiry(asNonEmptyString(tokens?.token_exchange_attestation));
  const refreshable =
    hasRefreshToken &&
    ((refreshWindowEndsAt !== null && nowSeconds < refreshWindowEndsAt) ||
      (sessionExpiresAt !== null && sessionExpiresAt > nowSeconds));
  const operator = safeMis(config.operator);
  const mis = (accessToken === null ? null : extractMisFromToken(accessToken)) ?? operator;
  let status: SsoCredentialState;
  if (accessToken === null) {
    status = refreshable ? "refreshable" : "missing";
  } else if (expiresAt === null) {
    status = "unknown";
  } else if (nowSeconds < expiresAt) {
    status = "valid";
  } else {
    status = refreshable ? "refreshable" : "expired";
  }
  const mepUpdatedAt = epochSeconds(config.mepTokenUpdatedAt);
  const mepExpiresAt = mepUpdatedAt === null ? null : mepUpdatedAt + 48 * 3600;
  const mepTokenValid =
    asNonEmptyString(config.mepAccessToken) !== null &&
    mepExpiresAt !== null &&
    mepExpiresAt > nowSeconds;
  return {
    target: "ones2",
    status,
    source: file,
    mis,
    operator,
    environment: asNonEmptyString(config.environment),
    expires_at: isoFromSeconds(expiresAt),
    session_expires_at: isoFromSeconds(sessionExpiresAt),
    remaining_seconds: remainingSeconds(expiresAt, nowSeconds),
    has_refresh_token: hasRefreshToken,
    refreshable,
    updated_at: isoFromSeconds(updatedAt),
    mep_token_expires_at: isoFromSeconds(mepExpiresAt),
    mep_token_valid: mepTokenValid,
  };
}

function statusCatpaw(
  context: MeituanSsoContext,
  nowSeconds: number,
  deps: ResolvedMeituanSsoDeps,
): SsoToolStatusEntry {
  const file = NodePath.join(context.homeDir, ".catpaw", "sso_config.json");
  const read = readJsonFile(file, deps.fs);
  if (read.kind === "missing") return { target: "catpaw", status: "missing", source: file };
  if (read.kind === "unreadable" || read.value === undefined) {
    return {
      target: "catpaw",
      status: "unreadable",
      source: file,
      error: read.error ?? "invalid JSON",
    };
  }
  const ssoid = asNonEmptyString(read.value.ssoid);
  const misId = safeMis(read.value.misId);
  const updatedAt = epochSeconds(read.value.updatedAt);
  const expiresAt = updatedAt === null ? null : updatedAt + 12 * 3600;
  let status: SsoCredentialState;
  if (ssoid === null) status = "missing";
  else if (expiresAt === null) status = "unknown";
  else status = expiresAt > nowSeconds ? "valid" : "expired";
  const mis = (ssoid === null ? null : extractMisFromToken(ssoid)) ?? misId;
  return {
    target: "catpaw",
    status,
    source: file,
    mis,
    expires_at: isoFromSeconds(expiresAt),
    remaining_seconds: remainingSeconds(expiresAt, nowSeconds),
    updated_at: isoFromSeconds(updatedAt),
    ...(updatedAt === null ? {} : { note: "expires_at estimated from updatedAt + 12h" }),
  };
}

function statusOidcRoot(
  context: MeituanSsoContext,
  nowSeconds: number,
  deps: ResolvedMeituanSsoDeps,
): SsoToolStatusEntry {
  const file = NodePath.join(
    context.homeDir,
    ".sso-web-oidc-cli-storage",
    "product_f29616e499.json",
  );
  const read = readJsonFile(file, deps.fs);
  if (read.kind === "missing") return { target: "oidc_root", status: "missing", source: file };
  if (read.kind === "unreadable" || read.value === undefined) {
    return {
      target: "oidc_root",
      status: "unreadable",
      source: file,
      error: read.error ?? "invalid JSON",
    };
  }
  const config = read.value;
  const accessToken = asNonEmptyString(config.access_token);
  const refreshToken = asNonEmptyString(config.refresh_token);
  const hasRefreshToken = refreshToken !== null;
  const sessionExpiresAt = jwtExpiry(asNonEmptyString(config.token_exchange_attestation));
  const modifiedAt = epochSeconds(config.modified_at);
  const expiresAt = modifiedAt === null ? null : modifiedAt + 12 * 3600;
  const mis = accessToken === null ? null : extractMisFromToken(accessToken);
  const sessionValid = sessionExpiresAt !== null && sessionExpiresAt > nowSeconds;
  const canRefresh = sessionValid || (sessionExpiresAt === null && hasRefreshToken);
  let status: SsoCredentialState;
  if (accessToken === null) {
    status = canRefresh ? "refreshable" : "missing";
  } else if (expiresAt === null) {
    status = sessionValid ? "valid" : "unknown";
  } else if (expiresAt > nowSeconds) {
    status = "valid";
  } else {
    status = canRefresh ? "refreshable" : "expired";
  }
  return {
    target: "oidc_root",
    status,
    source: file,
    mis,
    expires_at: isoFromSeconds(expiresAt),
    session_expires_at: isoFromSeconds(sessionExpiresAt),
    remaining_seconds: remainingSeconds(expiresAt, nowSeconds),
    has_refresh_token: hasRefreshToken,
    refreshable: canRefresh,
    updated_at: isoFromSeconds(modifiedAt),
    ...(modifiedAt === null ? {} : { note: "expires_at estimated from modified_at + 12h" }),
  };
}

async function readStatusEntry(
  target: SsoStatusTool,
  context: MeituanSsoContext,
  nowSeconds: number,
  deps: ResolvedMeituanSsoDeps,
): Promise<SsoToolStatusEntry> {
  switch (target) {
    case "plus":
      return statusPlus(context, nowSeconds, deps);
    case "talos":
      return statusTalos(context, nowSeconds, deps);
    case "mtcurl":
      return statusMtcURL(context, nowSeconds, deps);
    case "cargo":
      return statusCargo(context, nowSeconds, deps);
    case "ones2":
      return statusOnes2(context, nowSeconds, deps);
    case "catpaw":
      return statusCatpaw(context, nowSeconds, deps);
    case "oidc_root":
      return statusOidcRoot(context, nowSeconds, deps);
  }
}

export async function ssoStatus(
  input: { readonly target?: SsoStatusTarget | undefined },
  context: MeituanSsoContext,
): Promise<SsoStatusResult> {
  const target = input.target ?? "all";
  const targets =
    target === "all" ? STATUS_TOOL_ORDER : STATUS_TOOL_ORDER.includes(target) ? [target] : [];
  if (targets.length === 0) throw new Error("Unsupported SSO status target.");
  const deps = resolveMeituanSsoDeps(context.deps);
  const nowMs = deps.now();
  const nowSeconds = Math.floor(nowMs / 1000);
  const tools: SsoToolStatusEntry[] = [];
  for (const entryTarget of targets) {
    tools.push(await readStatusEntry(entryTarget, context, nowSeconds, deps));
  }
  const summary: SsoStatusSummary = {
    total: tools.length,
    valid: tools.filter((entry) => entry.status === "valid").length,
    refreshable: tools.filter((entry) => entry.status === "refreshable").length,
    expired: tools.filter((entry) => entry.status === "expired").length,
    missing: tools.filter((entry) => entry.status === "missing").length,
    unreadable: tools.filter((entry) => entry.status === "unreadable").length,
    unknown: tools.filter((entry) => entry.status === "unknown").length,
  };
  const mis =
    tools.find((entry) => typeof entry.mis === "string" && entry.mis.length > 0)?.mis ?? null;
  const result: SsoStatusResult = {
    checked_at: isoFromMs(nowMs),
    mis,
    summary,
    tools,
  };
  return sanitizeStructuredValue(result) as SsoStatusResult;
}

export interface SsoDoctorIssue {
  readonly severity: "error" | "warning";
  readonly code: string;
  readonly message: string;
  readonly fix: string;
}

export interface SsoDoctorCallbackPort {
  readonly port: number;
  readonly used_by: string | null;
  readonly available: boolean;
  readonly owner_hint: string | null;
}

export interface SsoDoctorCliTool {
  readonly available: boolean;
  readonly path: string | null;
}

export interface SsoDoctorResult {
  readonly ok: boolean;
  readonly checked_at: string;
  readonly oidc_sdk: OidcSdkInstallation;
  readonly node_path: {
    readonly current: string | null;
    readonly configured: boolean;
    readonly recommended: string | null;
    readonly active_node: string | null;
    readonly nvm_versions: ReadonlyArray<string>;
  };
  readonly callback_ports: ReadonlyArray<SsoDoctorCallbackPort>;
  readonly mtsso_official: Awaited<ReturnType<typeof inspectMtssoOfficial>>;
  readonly cli_tools: {
    readonly mtcurl: SsoDoctorCliTool;
    readonly ones2: SsoDoctorCliTool;
    readonly "cargo-cli": SsoDoctorCliTool;
    readonly mcm: SsoDoctorCliTool;
    readonly "browser-sso-login.js": SsoDoctorCliTool;
  };
  readonly issues: ReadonlyArray<SsoDoctorIssue>;
}

function normalizeDoctorPorts(ports: ReadonlyArray<number> | undefined): ReadonlyArray<number> {
  if (ports === undefined) return DEFAULT_DOCTOR_PORTS;
  const unique: number[] = [];
  for (const port of ports) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    if (!unique.includes(port)) unique.push(port);
  }
  return unique;
}

function nodePathEntries(env: NodeJS.ProcessEnv): ReadonlyArray<string> {
  const entries: string[] = [];
  for (const entry of splitPathList(env.NODE_PATH, NodePath.delimiter)) {
    const resolved = NodePath.resolve(entry);
    if (!entries.includes(resolved)) entries.push(resolved);
  }
  return entries;
}

export async function ssoDoctor(
  input: { readonly ports?: ReadonlyArray<number> | undefined },
  context: MeituanSsoContext,
): Promise<SsoDoctorResult> {
  const deps = resolveMeituanSsoDeps(context.deps);
  const nowMs = deps.now();
  const ports = normalizeDoctorPorts(input.ports);
  const sdkInfo = resolveOidcSdkInstallation({
    env: context.env,
    homeDir: context.homeDir,
    deps: context.deps,
  });
  const probes = await Promise.all(ports.map((port) => probeCallbackPort(port, context.deps)));
  const mtssoOfficial = await inspectMtssoOfficial(
    context.env,
    context.homeDir,
    context.deps,
    sdkInfo,
  );
  const mtcurl = findCliExecutable("mtcurl", context.env, context.homeDir, context.deps);
  const ones2 = findCliExecutable("ones2", context.env, context.homeDir, context.deps);
  const cargoCli = findCliExecutable("cargo-cli", context.env, context.homeDir, context.deps);
  const mcm = findCliExecutable("mcm", context.env, context.homeDir, context.deps);
  const browserSsoLogin = findBrowserSsoLoginScript(context.homeDir, context.deps);
  const issues: SsoDoctorIssue[] = [];
  if (!sdkInfo.found) {
    issues.push({
      severity: "error",
      code: "oidc_sdk_not_found",
      message:
        "@mtfe/sso-web-oidc-cli was not found in NODE_PATH, ~/.local/share/mtcurl-oidc, nvm or global node_modules.",
      fix: "npm install -g @mtfe/sso-web-oidc-cli",
    });
  } else {
    if (!sdkInfo.node_path_configured) {
      issues.push({
        severity: "warning",
        code: "node_path_unset",
        message: `NODE_PATH is not configured; the installed SDK lives at ${sdkInfo.recommended_node_path ?? "an unknown path"}.`,
        fix: `export NODE_PATH="${sdkInfo.recommended_node_path ?? ""}"`,
      });
    } else if (
      sdkInfo.recommended_node_path !== null &&
      !nodePathEntries(context.env).includes(NodePath.resolve(sdkInfo.recommended_node_path))
    ) {
      issues.push({
        severity: "warning",
        code: "node_path_sdk_missing",
        message: "NODE_PATH is configured but does not include the directory holding the SDK.",
        fix: `export NODE_PATH="${sdkInfo.recommended_node_path}:$NODE_PATH"`,
      });
    }
  }
  for (const probe of probes) {
    if (probe.available) continue;
    const usedBy = PORT_USERS[probe.port] ?? "local SSO callback";
    issues.push({
      severity: "warning",
      code: "callback_port_in_use",
      message: `Callback port ${probe.port} (${usedBy}) is in use${probe.owner_hint === null ? "" : ` by ${probe.owner_hint}`}.`,
      fix: `Free port ${probe.port} before running a browser SSO refresh.`,
    });
  }
  if (!mtssoOfficial.installed) {
    issues.push({
      severity: "warning",
      code: "mtsso_auth_official_missing",
      message: "@mtfe/mtsso-auth-official was not found in the local node_modules.",
      fix: "npm install -g @mtfe/mtsso-auth-official",
    });
  } else if (mtssoOfficial.moa_local_exchange_path === null) {
    issues.push({
      severity: "warning",
      code: "mtsso_moa_local_exchange_missing",
      message: "mtsso-moa-local-exchange was not found on PATH or in a global Node bin directory.",
      fix: "npm install -g @mtfe/mtsso-auth-official and add its global bin directory to PATH",
    });
  }
  const result: SsoDoctorResult = {
    ok: issues.every((issue) => issue.severity !== "error"),
    checked_at: isoFromMs(nowMs),
    oidc_sdk: sdkInfo,
    node_path: {
      current: asNonEmptyString(context.env.NODE_PATH),
      configured: sdkInfo.node_path_configured,
      recommended: sdkInfo.recommended_node_path,
      active_node: sdkInfo.current_node_path,
      nvm_versions: sdkInfo.nvm_versions,
    },
    callback_ports: probes.map((probe) => ({
      port: probe.port,
      used_by: PORT_USERS[probe.port] ?? null,
      available: probe.available,
      owner_hint: probe.owner_hint,
    })),
    mtsso_official: mtssoOfficial,
    cli_tools: {
      mtcurl: { available: mtcurl !== null, path: mtcurl },
      ones2: { available: ones2 !== null, path: ones2 },
      "cargo-cli": { available: cargoCli !== null, path: cargoCli },
      mcm: { available: mcm !== null, path: mcm },
      "browser-sso-login.js": { available: browserSsoLogin !== null, path: browserSsoLogin },
    },
    issues,
  };
  return sanitizeStructuredValue(result) as SsoDoctorResult;
}

export interface SsoRefreshTargetResult {
  readonly target: SsoRefreshTargetName | "all";
  readonly ok: boolean;
  readonly status?: string | undefined;
  readonly mis?: string | null | undefined;
  readonly expires_at?: string | null | undefined;
  readonly session_expires_at?: string | null | undefined;
  readonly remaining_seconds?: number | null | undefined;
  readonly environment?: string | null | undefined;
  readonly error_code?: string | undefined;
  readonly message?: string | undefined;
  readonly suggestion?: string | undefined;
  readonly port?: number | undefined;
  readonly occupied_by?: string | null | undefined;
  readonly stdout?: string | undefined;
  readonly stderr?: string | undefined;
  readonly note?: string | undefined;
  readonly results?: ReadonlyArray<SsoRefreshTargetResult> | undefined;
}

function commandOutputs(
  result: SsoCommandResult,
): Pick<SsoRefreshTargetResult, "stdout" | "stderr"> {
  const stdout = result.stdout.trim();
  const stderr = result.stderr.trim();
  return {
    ...(stdout.length === 0 ? {} : { stdout: redactSensitiveText(stdout, 800) }),
    ...(stderr.length === 0 ? {} : { stderr: redactSensitiveText(stderr, 800) }),
  };
}

function failure(
  target: SsoRefreshTargetName,
  errorCode: string,
  message: string,
  options: Partial<
    Pick<
      SsoRefreshTargetResult,
      "suggestion" | "port" | "occupied_by" | "stdout" | "stderr" | "note"
    >
  > = {},
): SsoRefreshTargetResult {
  return {
    target,
    ok: false,
    error_code: errorCode,
    message,
    ...options,
  };
}

function fromStatusEntry(
  target: SsoRefreshTargetName,
  entry: SsoToolStatusEntry | undefined,
): SsoRefreshTargetResult {
  return {
    target,
    ok: true,
    status: "refreshed",
    mis: entry?.mis ?? null,
    expires_at: entry?.expires_at ?? null,
    ...(entry?.session_expires_at === undefined
      ? {}
      : { session_expires_at: entry.session_expires_at }),
    ...(entry?.remaining_seconds === undefined
      ? {}
      : { remaining_seconds: entry.remaining_seconds }),
    ...(entry?.environment === undefined ? {} : { environment: entry.environment }),
  };
}

function verificationFailure(
  target: SsoRefreshTargetName,
  entry: SsoToolStatusEntry | undefined,
  outputs: Pick<SsoRefreshTargetResult, "stdout" | "stderr">,
): SsoRefreshTargetResult {
  const status = entry?.status ?? "missing";
  const empty = status === "missing" || status === "unreadable" || status === "unknown";
  return failure(
    target,
    empty ? "empty_credential" : "credential_invalid",
    `Credential verification failed after refresh (status: ${status}).`,
    {
      suggestion:
        "Complete the browser sign-in and confirm the credential file now holds a non-empty, unexpired token.",
      ...outputs,
    },
  );
}

function buildInlineOidcLoginScript(context: MeituanSsoContext): string {
  const plusConfigDir =
    context.env.PLUS_CLI_CONFIG_DIR?.trim() ||
    NodePath.join(context.homeDir, ".config", "plus-cli");
  const plusConfigFile = NodePath.join(plusConfigDir, "config.json");
  const talosDir = NodePath.join(context.homeDir, ".config", "talos-cli-nodejs");
  const talosConfigFile = NodePath.join(talosDir, "config.json");
  const talosTokenFile = NodePath.join(talosDir, "sso-token.json");
  const clientId = context.env.PLUS_SSO_CLIENT_ID?.trim() || "1452823222";
  return `
const fs = require("fs");
const path = require("path");
const { SSOCliClient, SSOAccessEnvType } = require("@mtfe/sso-web-oidc-cli");
const plusConfigFile = ${JSON.stringify(plusConfigFile)};
const talosConfigFile = ${JSON.stringify(talosConfigFile)};
const talosTokenFile = ${JSON.stringify(talosTokenFile)};
const clientId = ${JSON.stringify(clientId)};
const envName = process.env.PLUS_CLI_ENV || "product";
const accessEnv = envName === "test" ? SSOAccessEnvType.test : SSOAccessEnvType.product;
function readJson(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}
function atomicWrite(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + ".tmp." + process.pid + "." + require("crypto").randomBytes(6).toString("hex");
  try {
    fs.writeFileSync(temp, JSON.stringify(value, null, 2) + "\\n", { mode: 0o600 });
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, file);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch {}
    throw error;
  }
  try { fs.chmodSync(file, 0o600); } catch {}
}
(async () => {
  let savedToken = {};
  const tokenStorage = {
    async get() { return readJson(talosTokenFile); },
    async set(token) {
      savedToken = { ...savedToken, ...(token && typeof token === "object" ? token : {}) };
      atomicWrite(talosTokenFile, savedToken);
    },
  };
  const client = new SSOCliClient({
    clientId,
    accessEnv,
    localPortList: [8080],
    tokenStorage,
  });
  const result = await client.login();
  if (!result || !result.access_token) {
    console.log(JSON.stringify({ success: false, error: "empty_token" }));
    process.exitCode = 2;
    return;
  }
  const now = Math.floor(Date.now() / 1000);
  const expiresIn = typeof result.expires_in === "number" && result.expires_in > 0 ? result.expires_in : 3600;
  const expiresAt = now + expiresIn;
  let mis = "";
  try {
    const parts = String(result.access_token).split("**");
    if (parts.length >= 4) {
      const info = Buffer.from(parts[3], "base64").toString("utf8").split(",");
      if (info[1]) mis = info[1];
    }
  } catch {}
  const plus = readJson(plusConfigFile);
  atomicWrite(plusConfigFile, {
    ...plus,
    token: result.access_token,
    refreshToken: result.refresh_token || savedToken.refresh_token || "",
    expiresAt,
    auth_method: "browser_sso",
    client_id: clientId,
    environment: envName,
    updated_at: now,
    ...(mis ? { operator: mis, user_mis_id: mis } : {}),
  });
  const talos = readJson(talosConfigFile);
  const ssoTokens = talos.ssoTokens && typeof talos.ssoTokens === "object" ? talos.ssoTokens : {};
  talos.ssoTokens = {
    ...ssoTokens,
    plus: {
      accessToken: result.access_token,
      refreshToken: result.refresh_token || savedToken.refresh_token || "",
      expiresAt,
    },
  };
  atomicWrite(talosConfigFile, talos);
  atomicWrite(talosTokenFile, {
    ...savedToken,
    access_token: result.access_token,
    refresh_token: result.refresh_token ?? savedToken.refresh_token ?? "",
    id_token: result.id_token ?? savedToken.id_token ?? null,
    token_exchange_attestation:
      result.token_exchange_attestation ?? savedToken.token_exchange_attestation ?? null,
    modified_at: Date.now(),
  });
  console.log(JSON.stringify({ success: true, mis: mis || null, expires_at: expiresAt }));
})().catch((error) => {
  const message = error && error.message ? String(error.message) : "login failed";
  console.error("[SSO] login failed: " + message);
  console.log(JSON.stringify({ success: false, error: "login_failed" }));
  process.exitCode = 1;
});
`.trim();
}

async function refreshPlusOrTalos(
  target: "plus" | "talos",
  context: MeituanSsoContext,
  timeoutSeconds: number,
  timeoutMs: number,
  deps: ResolvedMeituanSsoDeps,
): Promise<SsoRefreshTargetResult> {
  const sdkInfo = resolveOidcSdkInstallation({
    env: context.env,
    homeDir: context.homeDir,
    deps: context.deps,
  });
  if (!sdkInfo.found || sdkInfo.sdk_root_dir === null) {
    return failure(target, "sdk_not_found", "@mtfe/sso-web-oidc-cli SDK was not found.", {
      suggestion:
        "Install @mtfe/sso-web-oidc-cli globally (npm install -g @mtfe/sso-web-oidc-cli) or configure NODE_PATH to its node_modules directory.",
    });
  }
  const portProbe = await probeCallbackPort(8080, context.deps);
  if (!portProbe.available) {
    return failure(target, "port_in_use", "Callback port 8080 is already in use.", {
      port: 8080,
      occupied_by: portProbe.owner_hint,
      suggestion:
        "Stop the process listening on port 8080 (plus-cli / ones2 or a stale login flow) and retry.",
    });
  }
  const nodePath = findModernNodeExecutable(context.env, context.homeDir, sdkInfo, context.deps);
  if (nodePath === null) {
    return failure(target, "node_not_found", "A Node.js executable was not found.", {
      suggestion: "Install Node.js 20 or newer and ensure it is available on PATH.",
    });
  }
  const childEnv = buildAugmentedNodeEnv(context.env, context.homeDir, sdkInfo, context.deps);
  const scriptPath = findBrowserSsoLoginScript(context.homeDir, context.deps);
  const args =
    scriptPath !== null
      ? ["--no-deprecation", scriptPath]
      : ["--no-deprecation", "-e", buildInlineOidcLoginScript(context)];
  let result: SsoCommandResult;
  try {
    result = await deps.runCommand({
      command: nodePath,
      args,
      env: childEnv,
      timeoutMs,
      maxOutputBytes: 64 * 1024,
    });
  } catch (error) {
    return failure(target, "refresh_failed", "The SSO login process could not be started.", {
      suggestion: "Check that Node.js and the OIDC SDK are installed correctly and retry.",
      stderr: redactSensitiveText(error instanceof Error ? error.message : String(error), 800),
    });
  }
  const outputs = commandOutputs(result);
  if (result.timedOut) {
    return failure(
      target,
      "refresh_timeout",
      `SSO login timed out after ${timeoutSeconds} seconds.`,
      {
        suggestion:
          "Retry and finish the sign-in in the browser window before the timeout expires.",
        ...outputs,
      },
    );
  }
  if (result.exitCode !== 0) {
    return failure(target, "refresh_failed", `SSO login exited with code ${result.exitCode}.`, {
      suggestion:
        "Retry the sign-in; if the callback port or client configuration is rejected, run sso_doctor for diagnostics.",
      ...outputs,
    });
  }
  const status = await ssoStatus({ target }, context);
  const entry = status.tools.find((tool) => tool.target === target);
  if (entry?.status !== "valid") {
    return verificationFailure(target, entry, outputs);
  }
  return {
    ...fromStatusEntry(target, entry),
    ...outputs,
    ...(target === "talos" && scriptPath !== null
      ? { note: "Talos config.json was updated by browser-sso-login.js." }
      : {}),
  };
}

async function refreshMtcurl(
  context: MeituanSsoContext,
  timeoutSeconds: number,
  timeoutMs: number,
  deps: ResolvedMeituanSsoDeps,
): Promise<SsoRefreshTargetResult> {
  const mtcurlPath = findCliExecutable("mtcurl", context.env, context.homeDir, context.deps);
  if (mtcurlPath === null) {
    return failure("mtcurl", "cli_not_found", "mtcurl CLI was not found.", {
      suggestion: "Install mtcurl and ensure ~/.local/bin or its install directory is on PATH.",
    });
  }
  const sdkInfo = resolveOidcSdkInstallation({
    env: context.env,
    homeDir: context.homeDir,
    deps: context.deps,
  });
  if (!sdkInfo.found || sdkInfo.sdk_root_dir === null) {
    return failure("mtcurl", "sdk_not_found", "@mtfe/sso-web-oidc-cli SDK was not found.", {
      suggestion:
        "Install @mtfe/sso-web-oidc-cli (or place it under ~/.local/share/mtcurl-oidc) and retry.",
    });
  }
  const portProbe = await probeCallbackPort(9152, context.deps);
  if (!portProbe.available) {
    return failure("mtcurl", "port_in_use", "Callback port 9152 is already in use.", {
      port: 9152,
      occupied_by: portProbe.owner_hint,
      suggestion: "Stop the process using port 9152 (sso-oidc / mtcurl / T3 OIDC) and retry.",
    });
  }
  const childEnv = buildAugmentedNodeEnv(context.env, context.homeDir, sdkInfo, context.deps);
  const before = await ssoStatus({ target: "mtcurl" }, context);
  const beforeEntry = before.tools.find((tool) => tool.target === "mtcurl");
  let result: SsoCommandResult;
  try {
    result = await deps.runCommand({
      command: mtcurlPath,
      args: [
        "--auth-mode",
        "local-oidc",
        "--allow-login",
        "--oidc-sdk-dir",
        sdkInfo.sdk_root_dir,
        "--auth-max-wait",
        String(timeoutSeconds),
        "--diagnose",
        "https://km.sankuai.com/",
      ],
      env: childEnv,
      timeoutMs,
      maxOutputBytes: 64 * 1024,
    });
  } catch (error) {
    return failure("mtcurl", "refresh_failed", "The mtcurl login process could not be started.", {
      suggestion: "Check the mtcurl installation and retry.",
      stderr: redactSensitiveText(error instanceof Error ? error.message : String(error), 800),
    });
  }
  const outputs = commandOutputs(result);
  if (result.timedOut) {
    return failure(
      "mtcurl",
      "refresh_timeout",
      `mtcurl login timed out after ${timeoutSeconds} seconds.`,
      {
        suggestion: "Retry and finish the browser sign-in before the timeout expires.",
        ...outputs,
      },
    );
  }
  const status = await ssoStatus({ target: "mtcurl" }, context);
  const entry = status.tools.find((tool) => tool.target === "mtcurl");
  if (result.exitCode !== 0) {
    const becameValid = beforeEntry?.status !== "valid" && entry?.status === "valid";
    const beforeExpires =
      beforeEntry?.expires_at == null ? NaN : Date.parse(beforeEntry.expires_at);
    const afterExpires = entry?.expires_at == null ? NaN : Date.parse(entry.expires_at);
    const extendedExpiry =
      Number.isFinite(beforeExpires) &&
      Number.isFinite(afterExpires) &&
      afterExpires > beforeExpires;
    if (!becameValid && !extendedExpiry) {
      return failure(
        "mtcurl",
        "refresh_failed",
        `mtcurl login exited with code ${result.exitCode}.`,
        {
          suggestion:
            "Retry the sign-in; run sso_doctor if port 9152 or the OIDC SDK needs attention.",
          ...outputs,
        },
      );
    }
  }
  if (entry?.status === "valid") {
    return { ...fromStatusEntry("mtcurl", entry), ...outputs };
  }
  return verificationFailure("mtcurl", entry, outputs);
}

async function refreshOnes2(
  context: MeituanSsoContext,
  timeoutMs: number,
  deps: ResolvedMeituanSsoDeps,
): Promise<SsoRefreshTargetResult> {
  const ones2Path = findCliExecutable("ones2", context.env, context.homeDir, context.deps);
  if (ones2Path === null) {
    return failure("ones2", "cli_not_found", "ones2 CLI was not found.", {
      suggestion:
        "Install @ee/mep-ones-cli (ones2) and ensure its global bin directory is on PATH.",
    });
  }
  const before = await ssoStatus({ target: "ones2" }, context);
  const beforeEntry = before.tools.find((tool) => tool.target === "ones2");
  const canRefreshSilently =
    beforeEntry?.refreshable === true && beforeEntry.has_refresh_token === true;
  if (!canRefreshSilently) {
    const portProbe = await probeCallbackPort(8080, context.deps);
    if (!portProbe.available) {
      return failure("ones2", "port_in_use", "Callback port 8080 is already in use.", {
        port: 8080,
        occupied_by: portProbe.owner_hint,
        suggestion:
          "Stop the process using port 8080 (plus-cli / ones2) or sign in with a valid refresh token.",
      });
    }
  }
  const sdkInfo = resolveOidcSdkInstallation({
    env: context.env,
    homeDir: context.homeDir,
    deps: context.deps,
  });
  const childEnv = buildAugmentedNodeEnv(context.env, context.homeDir, sdkInfo, context.deps);
  let result: SsoCommandResult;
  try {
    result = await deps.runCommand({
      command: ones2Path,
      args: ["sso", "refresh"],
      env: childEnv,
      timeoutMs,
      maxOutputBytes: 64 * 1024,
    });
  } catch (error) {
    return failure("ones2", "refresh_failed", "The ones2 refresh process could not be started.", {
      suggestion: "Check the ones2 installation and retry.",
      stderr: redactSensitiveText(error instanceof Error ? error.message : String(error), 800),
    });
  }
  const outputs = commandOutputs(result);
  if (result.timedOut) {
    return failure("ones2", "refresh_timeout", "ones2 sso refresh timed out.", {
      suggestion: "Retry with a valid refresh token or run ones2 sso login.",
      ...outputs,
    });
  }
  if (result.exitCode !== 0) {
    return failure(
      "ones2",
      "refresh_failed",
      `ones2 sso refresh exited with code ${result.exitCode}.`,
      {
        suggestion: "Run ones2 sso login if the refresh token is no longer valid.",
        ...outputs,
      },
    );
  }
  const status = await ssoStatus({ target: "ones2" }, context);
  const entry = status.tools.find((tool) => tool.target === "ones2");
  if (entry?.status === "valid") {
    return { ...fromStatusEntry("ones2", entry), ...outputs };
  }
  return verificationFailure("ones2", entry, outputs);
}

async function refreshCargo(
  context: MeituanSsoContext,
  timeoutMs: number,
  deps: ResolvedMeituanSsoDeps,
): Promise<SsoRefreshTargetResult> {
  const cargoCliPath = findCliExecutable("cargo-cli", context.env, context.homeDir, context.deps);
  if (cargoCliPath === null) {
    return failure("cargo", "cli_not_found", "cargo-cli was not found.", {
      suggestion: "Install @ee/cargo-cli and ensure its global bin directory is on PATH.",
    });
  }
  const portProbe = await probeCallbackPort(27890, context.deps);
  if (!portProbe.available) {
    return failure("cargo", "port_in_use", "Callback port 27890 is already in use.", {
      port: 27890,
      occupied_by: portProbe.owner_hint,
      suggestion: "Stop the process using port 27890 (cargo-cli) and retry.",
    });
  }
  const sdkInfo = resolveOidcSdkInstallation({
    env: context.env,
    homeDir: context.homeDir,
    deps: context.deps,
  });
  const childEnv = buildAugmentedNodeEnv(context.env, context.homeDir, sdkInfo, context.deps);
  let result: SsoCommandResult;
  try {
    result = await deps.runCommand({
      command: cargoCliPath,
      args: ["sso", "login", "--browser"],
      env: childEnv,
      timeoutMs,
      maxOutputBytes: 64 * 1024,
    });
  } catch (error) {
    return failure("cargo", "refresh_failed", "The cargo-cli login process could not be started.", {
      suggestion: "Check the cargo-cli installation and retry.",
      stderr: redactSensitiveText(error instanceof Error ? error.message : String(error), 800),
    });
  }
  const outputs = commandOutputs(result);
  if (result.timedOut) {
    return failure("cargo", "refresh_timeout", "cargo-cli sso login timed out.", {
      suggestion: "Retry and finish the browser sign-in before the timeout expires.",
      ...outputs,
    });
  }
  if (result.exitCode !== 0) {
    return failure(
      "cargo",
      "refresh_failed",
      `cargo-cli sso login exited with code ${result.exitCode}.`,
      {
        suggestion: "Retry the sign-in; run sso_doctor if port 27890 or browser access is blocked.",
        ...outputs,
      },
    );
  }
  const status = await ssoStatus({ target: "cargo" }, context);
  const entry = status.tools.find((tool) => tool.target === "cargo");
  if (entry?.status === "valid") {
    return { ...fromStatusEntry("cargo", entry), ...outputs };
  }
  return verificationFailure("cargo", entry, outputs);
}

export async function ssoRefresh(
  input: {
    readonly target: SsoRefreshTarget;
    readonly timeout_seconds?: number | undefined;
  },
  context: MeituanSsoContext,
): Promise<SsoRefreshTargetResult> {
  const requested = input.timeout_seconds ?? 120;
  const timeoutSeconds = Number.isFinite(requested)
    ? Math.min(300, Math.max(15, Math.floor(requested)))
    : 120;
  const timeoutMs = timeoutSeconds * 1000;
  const deps = resolveMeituanSsoDeps(context.deps);
  let result: SsoRefreshTargetResult;
  if (input.target === "all") {
    const results: SsoRefreshTargetResult[] = [];
    results.push(await refreshPlusOrTalos("plus", context, timeoutSeconds, timeoutMs, deps));
    results.push(await refreshMtcurl(context, timeoutSeconds, timeoutMs, deps));
    results.push(await refreshOnes2(context, timeoutMs, deps));
    results.push(await refreshCargo(context, timeoutMs, deps));
    result = {
      target: "all",
      ok: results.every((entry) => entry.ok),
      results,
    };
  } else {
    switch (input.target) {
      case "plus":
      case "talos":
        result = await refreshPlusOrTalos(input.target, context, timeoutSeconds, timeoutMs, deps);
        break;
      case "mtcurl":
        result = await refreshMtcurl(context, timeoutSeconds, timeoutMs, deps);
        break;
      case "ones2":
        result = await refreshOnes2(context, timeoutMs, deps);
        break;
      case "cargo":
        result = await refreshCargo(context, timeoutMs, deps);
        break;
      default:
        throw new Error("Unsupported SSO refresh target.");
    }
  }
  return sanitizeStructuredValue(result) as SsoRefreshTargetResult;
}
