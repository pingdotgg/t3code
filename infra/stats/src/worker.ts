// oxlint-disable effecttsgo/global-date -- Standalone Cloudflare Worker with zero runtime dependencies.
const MAX_BODY_BYTES = 1_024;
const DAY_MS = 24 * 60 * 60 * 1_000;

const INSTALL_ID_PATTERN = /^[0-9a-f]{64}$/;
const VERSION_PATTERN = /^[0-9A-Za-z.+-]{1,64}$/;
const ARCH_PATTERN = /^[a-z0-9_-]{1,16}$/;

const VALID_OS = new Set(["macOS", "Linux", "Windows", "Android", "other"]);
const VALID_MODES = new Set(["desktop", "web"]);
const VALID_CHANNELS = new Set(["stable", "nightly", "preview", "dev"]);
const VALID_BUILD_KINDS = new Set(["stable", "rc", "nightly", "localtest", "dev"]);

export interface D1PreparedStatement {
  bind(...values: ReadonlyArray<unknown>): D1PreparedStatement;
  run(): Promise<unknown>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ readonly results: ReadonlyArray<T> }>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
}

export interface StatsEnv {
  readonly DB: D1Database;
  readonly STATS_READ_TOKEN?: string;
}

interface ParsedPing {
  readonly installId: string;
  readonly version: string;
  readonly os: string;
  readonly arch: string;
  readonly mode: string;
  readonly channel: string;
  readonly buildKind: string;
  readonly internal: boolean;
}

function parsePing(raw: unknown): ParsedPing | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const { installId, version, os, arch, mode, channel, buildKind, internal } = record;
  if (typeof installId !== "string" || !INSTALL_ID_PATTERN.test(installId)) return null;
  if (typeof version !== "string" || !VERSION_PATTERN.test(version)) return null;
  if (typeof os !== "string" || !VALID_OS.has(os)) return null;
  if (typeof arch !== "string" || !ARCH_PATTERN.test(arch)) return null;
  if (typeof mode !== "string" || !VALID_MODES.has(mode)) return null;
  if (typeof channel !== "string" || !VALID_CHANNELS.has(channel)) return null;
  if (typeof buildKind !== "string" || !VALID_BUILD_KINDS.has(buildKind)) return null;
  if (internal !== undefined && typeof internal !== "boolean") return null;
  return {
    installId,
    version,
    os,
    arch,
    mode,
    channel,
    buildKind,
    internal: internal ?? false,
  };
}

async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const bytesA = new Uint8Array(hashA);
  const bytesB = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i += 1) {
    diff |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0);
  }
  return diff === 0;
}

async function handlePing(request: Request, env: StatsEnv, nowMs: number): Promise<Response> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const contentLength = Number(contentLengthHeader);
    if (!Number.isFinite(contentLength) || contentLength > MAX_BODY_BYTES) {
      return new Response("Payload too large", { status: 413 });
    }
  }

  const bodyBytes = new Uint8Array(await request.arrayBuffer());
  if (bodyBytes.byteLength > MAX_BODY_BYTES) {
    return new Response("Payload too large", { status: 413 });
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(new TextDecoder().decode(bodyBytes));
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }

  const ping = parsePing(parsedJson);
  if (ping === null) {
    return new Response("Invalid ping payload", { status: 400 });
  }

  await env.DB.prepare(
    `INSERT INTO installs (
      install_id, first_seen_at, last_seen_at,
      version, os, arch, mode, channel, build_kind, internal, ping_count
    ) VALUES (?1, ?2, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 1)
    ON CONFLICT(install_id) DO UPDATE SET
      last_seen_at = excluded.last_seen_at,
      version = excluded.version,
      os = excluded.os,
      arch = excluded.arch,
      mode = excluded.mode,
      channel = excluded.channel,
      build_kind = excluded.build_kind,
      internal = excluded.internal,
      ping_count = installs.ping_count + 1`,
  )
    .bind(
      ping.installId,
      nowMs,
      ping.version,
      ping.os,
      ping.arch,
      ping.mode,
      ping.channel,
      ping.buildKind,
      ping.internal ? 1 : 0,
    )
    .run();

  return new Response(null, { status: 204 });
}

interface TotalsRow {
  readonly allTime: number;
  readonly active24h: number;
  readonly active7d: number;
  readonly active30d: number;
  readonly new24h: number;
  readonly new7d: number;
  readonly new30d: number;
}

interface InternalCountRow {
  readonly internalCount: number;
}

interface VersionRow {
  readonly version: string;
  readonly count: number;
  readonly active7d: number;
}

interface OsRow {
  readonly os: string;
  readonly arch: string;
  readonly count: number;
  readonly active7d: number;
}

interface ModeRow {
  readonly mode: string;
  readonly count: number;
  readonly active7d: number;
}

interface BuildKindRow {
  readonly buildKind: string;
  readonly count: number;
  readonly active7d: number;
}

async function handleStats(request: Request, env: StatsEnv, nowMs: number): Promise<Response> {
  const expectedToken = env.STATS_READ_TOKEN?.trim() ?? "";
  if (expectedToken.length === 0) {
    return new Response("Stats read token not configured", { status: 503 });
  }

  const authHeader = request.headers.get("authorization") ?? "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length).trim() : "";
  if (token.length === 0 || !(await constantTimeEqual(token, expectedToken))) {
    return new Response("Unauthorized", { status: 401 });
  }

  const url = new URL(request.url);
  const includeInternal = url.searchParams.get("includeInternal") === "1";
  const filterClause = includeInternal ? "" : "WHERE internal = 0";

  const cutoff24h = nowMs - DAY_MS;
  const cutoff7d = nowMs - 7 * DAY_MS;
  const cutoff30d = nowMs - 30 * DAY_MS;

  const [totalsRow, internalRow, byVersion, byOs, byMode, byBuildKind] = await Promise.all([
    env.DB.prepare(
      `SELECT
        COUNT(*) AS allTime,
        COALESCE(SUM(CASE WHEN last_seen_at >= ?1 THEN 1 ELSE 0 END), 0) AS active24h,
        COALESCE(SUM(CASE WHEN last_seen_at >= ?2 THEN 1 ELSE 0 END), 0) AS active7d,
        COALESCE(SUM(CASE WHEN last_seen_at >= ?3 THEN 1 ELSE 0 END), 0) AS active30d,
        COALESCE(SUM(CASE WHEN first_seen_at >= ?1 THEN 1 ELSE 0 END), 0) AS new24h,
        COALESCE(SUM(CASE WHEN first_seen_at >= ?2 THEN 1 ELSE 0 END), 0) AS new7d,
        COALESCE(SUM(CASE WHEN first_seen_at >= ?3 THEN 1 ELSE 0 END), 0) AS new30d
      FROM installs
      ${filterClause}`,
    )
      .bind(cutoff24h, cutoff7d, cutoff30d)
      .first<TotalsRow>(),
    env.DB.prepare(
      "SELECT COUNT(*) AS internalCount FROM installs WHERE internal = 1",
    ).first<InternalCountRow>(),
    env.DB.prepare(
      `SELECT
        version,
        COUNT(*) AS count,
        COALESCE(SUM(CASE WHEN last_seen_at >= ?1 THEN 1 ELSE 0 END), 0) AS active7d
      FROM installs
      ${filterClause}
      GROUP BY version
      ORDER BY active7d DESC, count DESC, version DESC
      LIMIT 50`,
    )
      .bind(cutoff7d)
      .all<VersionRow>(),
    env.DB.prepare(
      `SELECT
        os,
        arch,
        COUNT(*) AS count,
        COALESCE(SUM(CASE WHEN last_seen_at >= ?1 THEN 1 ELSE 0 END), 0) AS active7d
      FROM installs
      ${filterClause}
      GROUP BY os, arch
      ORDER BY active7d DESC, count DESC`,
    )
      .bind(cutoff7d)
      .all<OsRow>(),
    env.DB.prepare(
      `SELECT
        mode,
        COUNT(*) AS count,
        COALESCE(SUM(CASE WHEN last_seen_at >= ?1 THEN 1 ELSE 0 END), 0) AS active7d
      FROM installs
      ${filterClause}
      GROUP BY mode
      ORDER BY active7d DESC, count DESC`,
    )
      .bind(cutoff7d)
      .all<ModeRow>(),
    env.DB.prepare(
      `SELECT
        build_kind AS buildKind,
        COUNT(*) AS count,
        COALESCE(SUM(CASE WHEN last_seen_at >= ?1 THEN 1 ELSE 0 END), 0) AS active7d
      FROM installs
      ${filterClause}
      GROUP BY build_kind
      ORDER BY active7d DESC, count DESC`,
    )
      .bind(cutoff7d)
      .all<BuildKindRow>(),
  ]);

  const payload = {
    generatedAt: new Date(nowMs).toISOString(),
    includeInternal,
    internalCount: internalRow?.internalCount ?? 0,
    totals: totalsRow ?? {
      allTime: 0,
      active24h: 0,
      active7d: 0,
      active30d: 0,
      new24h: 0,
      new7d: 0,
      new30d: 0,
    },
    byVersion: byVersion.results,
    byOs: byOs.results,
    byMode: byMode.results,
    byBuildKind: byBuildKind.results,
  };

  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

export async function handleRequest(
  request: Request,
  env: StatsEnv,
  nowMs: number = Date.now(),
): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (request.method === "GET" && pathname === "/health") {
    return new Response("ok", { status: 200 });
  }
  if (request.method === "POST" && pathname === "/ping") {
    return handlePing(request, env, nowMs);
  }
  if (request.method === "GET" && pathname === "/stats") {
    return handleStats(request, env, nowMs);
  }
  return new Response("Not found", { status: 404 });
}

export default {
  fetch(request: Request, env: StatsEnv): Promise<Response> {
    return handleRequest(request, env);
  },
};
