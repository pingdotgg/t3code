import { DurableObject } from "cloudflare:workers";
import { fits, parseCap, shortfall, utcDay, validSeconds } from "./domain/budget.ts";
import { toRecognition } from "./domain/recognition.ts";
import {
  EMPTY,
  parseAuthor,
  parseVocabulary,
  type StoredVocabulary,
  type Vocabulary,
} from "./domain/vocabulary.ts";
import { bearerToken, parseHostTokens, type HostToken } from "./domain/hostTokens.ts";
import type { AnalyticsBinding } from "@gils/analytics/worker";
import { ANALYTICS_BASE, forwardAnalytics } from "./analytics.ts";

interface Env {
  AI?: Ai;
  /** JSON `[{ hash, host, role }]` of the hosts' gils-hosts tokens (secret). */
  HOST_TOKEN_HASHES?: string;
  LEDGER: DurableObjectNamespace<Ledger>;
  DAILY_CAP_SECONDS?: string;
  /** Gils Analytics' `AnalyticsIngest` (production). */
  ANALYTICS?: AnalyticsBinding;
}

const MODEL = "@cf/openai/whisper-large-v3-turbo";
/** Base64 of about 25 min of the 32 kbit/s Opus the hosts send. */
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const LANGUAGE = /^[a-z]{2,3}$/;
const HISTORY_KEPT = 50;

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });
const bad = (error: string, status = 400) => json({ error }, status);

type Budget = { readonly day: string; readonly usedSeconds: number; readonly capSeconds: number };

/**
 * One instance holds the day's booked seconds and the vocabulary. A Durable Object runs one
 * request at a time, so hosts asking together cannot slip past the cap between read and write.
 */
export class Ledger extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS usage (day TEXT PRIMARY KEY, seconds REAL NOT NULL)`,
    );
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS vocabulary (
      revision INTEGER PRIMARY KEY, prompt TEXT NOT NULL, corrections TEXT NOT NULL,
      author TEXT NOT NULL, saved_at INTEGER NOT NULL)`);
  }

  private used(day: string): number {
    const row = this.ctx.storage.sql
      .exec<{ seconds: number }>(`SELECT seconds FROM usage WHERE day = ?`, day)
      .toArray()[0];
    return row?.seconds ?? 0;
  }

  private book(day: string, seconds: number): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO usage (day, seconds) VALUES (?1, ?2) ON CONFLICT (day) DO UPDATE SET seconds = seconds + excluded.seconds`,
      day,
      seconds,
    );
  }

  budget(day: string, cap: number): Budget {
    return { day, usedSeconds: this.used(day), capSeconds: cap };
  }

  /** The booked days before `day` that are still kept (a month), oldest first: for watching the cap. */
  earlierDays(day: string): ReadonlyArray<{ day: string; usedSeconds: number }> {
    return this.ctx.storage.sql
      .exec<{ day: string; seconds: number }>(
        `SELECT day, seconds FROM usage WHERE day < ? ORDER BY day`,
        day,
      )
      .toArray()
      .map((row) => ({ day: row.day, usedSeconds: row.seconds }));
  }

  /** Books the seconds when they fit; the answer is the budget after the attempt. */
  reserve(day: string, seconds: number, cap: number): Budget & { readonly ok: boolean } {
    const ok = fits(this.used(day), seconds, cap);
    if (ok) this.book(day, seconds);
    // Days older than a month are of no use to anyone.
    this.ctx.storage.sql.exec(
      `DELETE FROM usage WHERE day < ?`,
      utcDay(Date.now() - 31 * 86_400_000),
    );
    return { ok, ...this.budget(day, cap) };
  }

  /** Books what the model measured beyond the reservation, even past the cap: it was spent. */
  addSeconds(day: string, seconds: number): void {
    if (seconds > 0) this.book(day, seconds);
  }

  vocabulary(revision?: number): StoredVocabulary | null {
    const row = this.ctx.storage.sql
      .exec<{
        revision: number;
        prompt: string;
        corrections: string;
        author: string;
        saved_at: number;
      }>(
        revision === undefined
          ? `SELECT * FROM vocabulary ORDER BY revision DESC LIMIT 1`
          : `SELECT * FROM vocabulary WHERE revision = ?`,
        ...(revision === undefined ? [] : [revision]),
      )
      .toArray()[0];
    if (!row) return revision === undefined ? EMPTY : null;
    return {
      revision: row.revision,
      prompt: row.prompt,
      corrections: JSON.parse(row.corrections) as StoredVocabulary["corrections"],
      author: row.author,
      savedAt: row.saved_at,
    };
  }

  /** Saves only on top of the revision the writer read, so two edits never silently overwrite. */
  saveVocabulary(
    baseRevision: number,
    next: Vocabulary,
    author: string,
  ): { ok: boolean; current: StoredVocabulary } {
    const current = this.vocabulary() ?? EMPTY;
    if (current.revision !== baseRevision) return { ok: false, current };
    const revision = current.revision + 1;
    this.ctx.storage.sql.exec(
      `INSERT INTO vocabulary (revision, prompt, corrections, author, saved_at) VALUES (?, ?, ?, ?, ?)`,
      revision,
      next.prompt,
      JSON.stringify(next.corrections),
      author,
      Date.now(),
    );
    this.ctx.storage.sql.exec(
      `DELETE FROM vocabulary WHERE revision <= ?`,
      revision - HISTORY_KEPT,
    );
    return { ok: true, current: this.vocabulary() ?? EMPTY };
  }

  history(): ReadonlyArray<Omit<StoredVocabulary, "prompt" | "corrections">> {
    return this.ctx.storage.sql
      .exec<{ revision: number; author: string; saved_at: number }>(
        `SELECT revision, author, saved_at FROM vocabulary ORDER BY revision DESC`,
      )
      .toArray()
      .map((row) => ({ revision: row.revision, author: row.author, savedAt: row.saved_at }));
  }
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

let parsedTokens:
  | { readonly raw: string | undefined; readonly tokens: ReadonlyMap<string, HostToken> }
  | undefined;

/**
 * The hosts' gils-hosts token is the key here too, checked against the SHA-256 hashes in the
 * secret HOST_TOKEN_HASHES (home `tools/hosts/token.mjs sync-voice` sets it after every issue or
 * revoke). No call to gils-hosts and no storage read, so the check costs nothing per request.
 */
async function findHost(header: string | null, env: Env): Promise<HostToken | undefined> {
  const token = bearerToken(header);
  if (!token) return undefined;
  let parsed = parsedTokens;
  if (!parsed || parsed.raw !== env.HOST_TOKEN_HASHES) {
    parsed = { raw: env.HOST_TOKEN_HASHES, tokens: parseHostTokens(env.HOST_TOKEN_HASHES) };
    parsedTokens = parsed;
  }
  return parsed.tokens.get(await sha256(token));
}

type TranscribeBody = { audio?: unknown; seconds?: unknown; language?: unknown; prompt?: unknown };

async function transcribe(
  request: Request,
  env: Env,
  ledger: DurableObjectStub<Ledger>,
): Promise<Response> {
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > MAX_BODY_BYTES) return bad("too-large", 413);
  const body = (await request.json().catch(() => null)) as TranscribeBody | null;
  if (
    !body ||
    typeof body.audio !== "string" ||
    body.audio.length === 0 ||
    body.audio.length > MAX_BODY_BYTES
  ) {
    return bad("audio");
  }
  if (!validSeconds(body.seconds)) return bad("seconds");
  const language =
    typeof body.language === "string" && LANGUAGE.test(body.language) ? body.language : undefined;
  const prompt =
    typeof body.prompt === "string" && body.prompt.trim() ? body.prompt.slice(0, 1_500) : undefined;
  // gils-budget takes the AI binding away near the account's limit; hosts then fall back.
  if (!env.AI) return bad("ai-unavailable", 503);

  const day = utcDay(Date.now());
  const cap = parseCap(env.DAILY_CAP_SECONDS);
  const reservation = await ledger.reserve(day, body.seconds, cap);
  if (!reservation.ok) return json({ error: "cap-reached", budget: reservation }, 429);

  let output: unknown;
  try {
    output = await env.AI.run(MODEL, {
      audio: body.audio,
      task: "transcribe",
      vad_filter: true,
      ...(language ? { language } : {}),
      ...(prompt ? { initial_prompt: prompt } : {}),
    });
  } catch (error) {
    return json({ error: "ai-failed", detail: String(error).slice(0, 300) }, 502);
  }
  const recognition = toRecognition(output);
  const extra = shortfall(body.seconds, recognition.duration);
  if (extra > 0) await ledger.addSeconds(day, extra);
  return json({ ...recognition, budget: await ledger.budget(day, cap) });
}

async function route(request: Request, env: Env, path: string): Promise<Response> {
  const ledger = env.LEDGER.get(env.LEDGER.idFromName("ledger"));
  const method = request.method;
  if (method === "POST" && path === "/v1/transcribe") return transcribe(request, env, ledger);
  if (path.startsWith(`${ANALYTICS_BASE}/`))
    return (await forwardAnalytics(request, env.ANALYTICS)) ?? bad("not-found", 404);
  if (method === "GET" && path === "/v1/budget") {
    const day = utcDay(Date.now());
    // `days` came later (claude-watchdog#75, the Zentrale charts them); older readers ignore it.
    const [budget, days] = await Promise.all([
      ledger.budget(day, parseCap(env.DAILY_CAP_SECONDS)),
      ledger.earlierDays(day),
    ]);
    return json({ ...budget, days });
  }
  if (method === "GET" && path === "/v1/vocabulary") return json(await ledger.vocabulary());
  if (method === "GET" && path === "/v1/vocabulary/history")
    return json({ revisions: await ledger.history() });
  const revision = /^\/v1\/vocabulary\/([0-9]+)$/.exec(path)?.[1];
  if (method === "GET" && revision) {
    const stored = await ledger.vocabulary(Number(revision));
    return stored ? json(stored) : bad("not-found", 404);
  }
  if (method === "PUT" && path === "/v1/vocabulary") {
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body.baseRevision !== "number") return bad("baseRevision");
    const next = parseVocabulary(body);
    if (typeof next === "string") return bad(next);
    const saved = await ledger.saveVocabulary(body.baseRevision, next, parseAuthor(body.author));
    return json(saved.current, saved.ok ? 200 : 409);
  }
  return bad("not-found", 404);
}

export default {
  async fetch(request, env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/health") return json({ ok: true });
    const host = await findHost(request.headers.get("authorization"), env);
    if (!host) return bad("unauthorized", 401);
    return route(request, env, path);
  },
} satisfies ExportedHandler<Env>;
