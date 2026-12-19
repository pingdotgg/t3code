import { DurableObject } from "cloudflare:workers";
import { fits, parseCap, shortfall, utcDay, validSeconds } from "./domain/budget.ts";
import { toRecognition, type Recognition } from "./domain/recognition.ts";
import {
  EMPTY,
  parseAuthor,
  parseVocabulary,
  type StoredVocabulary,
  type Vocabulary,
} from "./domain/vocabulary.ts";
import { bearerToken, parseHostTokens, type HostToken } from "./domain/hostTokens.ts";
import {
  DEVICE_TOKEN_TTL_MS,
  newDeviceToken,
  parseDeviceLabel,
  splitDevicePath,
} from "./domain/devices.ts";
import {
  estimatedSeconds,
  isValidJobId,
  JOB_KEPT_MS,
  MAX_DIRECT_AUDIO_BYTES,
  publicJob,
  REFUSAL_MESSAGES,
  splitUpload,
  STALE_TRANSCRIPTION_MS,
  UNCLEAR_MESSAGE,
  type CloudJob,
  type Refusal,
} from "./domain/jobs.ts";
import { finishTranscript } from "./domain/transcript.ts";
import type { AnalyticsBinding } from "@gils/analytics/worker";
import { forwardAnalytics } from "./analytics.ts";
import {
  accessLine,
  decide,
  errorLine,
  DEVICE_ROUTES,
  matchRoute,
  ROUTES,
  type Actor,
  type Match,
} from "./access.ts";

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

type Budget = {
  readonly day: string;
  readonly usedSeconds: number;
  readonly capSeconds: number;
};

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
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS devices (
      id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, label TEXT NOT NULL, host TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER)`);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS jobs (
      device_id TEXT NOT NULL, id TEXT NOT NULL, status TEXT NOT NULL, transcript TEXT,
      held_transcript TEXT, speaker TEXT, last_error TEXT, elsewhere INTEGER NOT NULL DEFAULT 0,
      audio_seconds REAL NOT NULL, started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (device_id, id))`);
  }

  createDevice(hash: string, label: string, host: string, now: number) {
    const id = crypto.randomUUID();
    const expiresAt = now + DEVICE_TOKEN_TTL_MS;
    this.ctx.storage.sql.exec(
      `INSERT INTO devices (id, hash, label, host, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)`,
      id,
      hash,
      label,
      host,
      now,
      expiresAt,
    );
    // Expired tokens are of no use; revoked ones stay a month so the list shows what happened.
    this.ctx.storage.sql.exec(
      `DELETE FROM devices WHERE expires_at < ?1 OR revoked_at < ?1 - 30 * 86400000`,
      now,
    );
    return { id, expiresAt };
  }

  devices() {
    return this.ctx.storage.sql
      .exec<{
        id: string;
        label: string;
        host: string;
        created_at: number;
        expires_at: number;
        revoked_at: number | null;
      }>(
        `SELECT id, label, host, created_at, expires_at, revoked_at FROM devices ORDER BY created_at`,
      )
      .toArray()
      .map((row) => ({
        id: row.id,
        label: row.label,
        issuedBy: row.host,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        revokedAt: row.revoked_at,
      }));
  }

  revokeDevice(id: string, now: number): boolean {
    const changed = this.ctx.storage.sql.exec(
      `UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`,
      now,
      id,
    ).rowsWritten;
    this.ctx.storage.sql.exec(`DELETE FROM jobs WHERE device_id = ?`, id);
    return changed > 0;
  }

  deviceFor(hash: string, now: number): string | null {
    const row = this.ctx.storage.sql
      .exec<{ id: string }>(
        `SELECT id FROM devices WHERE hash = ? AND revoked_at IS NULL AND expires_at > ?`,
        hash,
        now,
      )
      .toArray()[0];
    return row?.id ?? null;
  }

  job(deviceId: string, id: string): CloudJob | null {
    const row = this.ctx.storage.sql
      .exec<{
        id: string;
        status: CloudJob["status"];
        transcript: string | null;
        held_transcript: string | null;
        speaker: string | null;
        last_error: string | null;
        elsewhere: number;
        audio_seconds: number;
        started_at: number;
      }>(`SELECT * FROM jobs WHERE device_id = ? AND id = ?`, deviceId, id)
      .toArray()[0];
    return row
      ? {
          id: row.id,
          status: row.status,
          transcript: row.transcript,
          heldTranscript: row.held_transcript,
          speaker: row.speaker,
          lastError: row.last_error,
          elsewhere: row.elsewhere === 1,
          audioSeconds: row.audio_seconds,
          startedAt: row.started_at,
        }
      : null;
  }

  /**
   * Starts a transcription unless one runs or ran already: a retried upload gets that job. A run
   * that never ended (its request died) counts as gone after a while, so the upload redoes it.
   */
  beginJob(
    deviceId: string,
    id: string,
    speaker: string | null,
    audioSeconds: number,
    now: number,
  ): { readonly started: boolean; readonly job: CloudJob } {
    const existing = this.job(deviceId, id);
    if (
      existing &&
      (existing.status !== "transcribing" || now - existing.startedAt < STALE_TRANSCRIPTION_MS)
    ) {
      return { started: false, job: existing };
    }
    this.ctx.storage.sql.exec(`DELETE FROM jobs WHERE updated_at < ?`, now - JOB_KEPT_MS);
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO jobs (device_id, id, status, speaker, audio_seconds, started_at, updated_at)
       VALUES (?, ?, 'transcribing', ?, ?, ?, ?)`,
      deviceId,
      id,
      speaker,
      audioSeconds,
      now,
      now,
    );
    return { started: true, job: this.job(deviceId, id)! };
  }

  finishJob(
    deviceId: string,
    id: string,
    result: Pick<CloudJob, "status" | "transcript" | "heldTranscript" | "lastError" | "elsewhere">,
    now: number,
  ): CloudJob | null {
    this.ctx.storage.sql.exec(
      `UPDATE jobs SET status = ?, transcript = ?, held_transcript = ?, last_error = ?, elsewhere = ?,
       updated_at = ? WHERE device_id = ? AND id = ?`,
      result.status,
      result.transcript,
      result.heldTranscript,
      result.lastError,
      result.elsewhere ? 1 : 0,
      now,
      deviceId,
      id,
    );
    return this.job(deviceId, id);
  }

  /** Unclear words go out as they are; any other failure is forgotten, so the phone uploads again. */
  retryJob(deviceId: string, id: string, now: number): CloudJob | null {
    const job = this.job(deviceId, id);
    if (job?.status !== "failed") return job;
    if (job.heldTranscript !== null) {
      return this.finishJob(
        deviceId,
        id,
        {
          status: "done",
          transcript: job.heldTranscript,
          heldTranscript: null,
          lastError: null,
          elsewhere: false,
        },
        now,
      );
    }
    this.forgetJob(deviceId, id);
    return null;
  }

  forgetJob(deviceId: string, id: string): void {
    this.ctx.storage.sql.exec(`DELETE FROM jobs WHERE device_id = ? AND id = ?`, deviceId, id);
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
      .map((row) => ({
        revision: row.revision,
        author: row.author,
        savedAt: row.saved_at,
      }));
  }
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

let parsedTokens:
  | {
      readonly raw: string | undefined;
      readonly tokens: ReadonlyMap<string, HostToken>;
    }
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
    parsed = {
      raw: env.HOST_TOKEN_HASHES,
      tokens: parseHostTokens(env.HOST_TOKEN_HASHES),
    };
    parsedTokens = parsed;
  }
  return parsed.tokens.get(await sha256(token));
}

type WhisperInput = {
  readonly audio: string;
  readonly seconds: number;
  readonly language: string | undefined;
  readonly prompt: string | undefined;
};

type WhisperResult =
  | {
      readonly ok: true;
      readonly recognition: Recognition;
      readonly budget: Budget;
    }
  | {
      readonly ok: false;
      readonly error: Refusal;
      readonly status: number;
      readonly detail?: string;
      readonly budget?: Budget;
    };

/** Books the seconds under the shared cap, then runs the model; both hosts and phones come here. */
async function runWhisper(
  env: Env,
  ledger: DurableObjectStub<Ledger>,
  input: WhisperInput,
): Promise<WhisperResult> {
  // gils-budget takes the AI binding away near the account's limit; callers then fall back.
  if (!env.AI) return { ok: false, error: "ai-unavailable", status: 503 };
  const day = utcDay(Date.now());
  const cap = parseCap(env.DAILY_CAP_SECONDS);
  const reservation = await ledger.reserve(day, input.seconds, cap);
  if (!reservation.ok) {
    const { ok: _, ...budget } = reservation;
    return { ok: false, error: "cap-reached", status: 429, budget };
  }
  let output: unknown;
  try {
    output = await env.AI.run(MODEL, {
      audio: input.audio,
      task: "transcribe",
      vad_filter: true,
      ...(input.language ? { language: input.language } : {}),
      ...(input.prompt ? { initial_prompt: input.prompt } : {}),
    });
  } catch (error) {
    return {
      ok: false,
      error: "ai-failed",
      status: 502,
      detail: String(error).slice(0, 300),
    };
  }
  const recognition = toRecognition(output);
  const extra = shortfall(input.seconds, recognition.duration);
  if (extra > 0) await ledger.addSeconds(day, extra);
  return { ok: true, recognition, budget: await ledger.budget(day, cap) };
}

type TranscribeBody = {
  audio?: unknown;
  seconds?: unknown;
  language?: unknown;
  prompt?: unknown;
};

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
  const result = await runWhisper(env, ledger, {
    audio: body.audio,
    seconds: body.seconds,
    language:
      typeof body.language === "string" && LANGUAGE.test(body.language) ? body.language : undefined,
    prompt:
      typeof body.prompt === "string" && body.prompt.trim()
        ? body.prompt.slice(0, 1_500)
        : undefined,
  });
  if (!result.ok) {
    return json(
      {
        error: result.error,
        ...(result.detail ? { detail: result.detail } : {}),
        ...(result.budget ? { budget: result.budget } : {}),
      },
      result.status,
    );
  }
  return json({ ...result.recognition, budget: result.budget });
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

/** Workers AI fails now and then (t3code#145); one more try before a host takes over. */
const WHISPER_TRIES = 2;

async function transcribeUpload(
  env: Env,
  ledger: DurableObjectStub<Ledger>,
  deviceId: string,
  id: string,
  audio: Uint8Array,
  language: string | undefined,
): Promise<CloudJob | null> {
  const refuse = (error: Refusal) =>
    ledger.finishJob(
      deviceId,
      id,
      {
        status: "failed",
        transcript: null,
        heldTranscript: null,
        lastError: REFUSAL_MESSAGES[error],
        elsewhere: true,
      },
      Date.now(),
    );
  if (audio.length > MAX_DIRECT_AUDIO_BYTES) return refuse("too-large");
  const vocabulary = (await ledger.vocabulary()) ?? EMPTY;
  const input = {
    audio: toBase64(audio),
    seconds: estimatedSeconds(audio.length),
    language,
    prompt: vocabulary.prompt.trim() ? vocabulary.prompt.slice(0, 1_500) : undefined,
  };
  let result = await runWhisper(env, ledger, input);
  for (
    let tries = 1;
    !result.ok && result.error === "ai-failed" && tries < WHISPER_TRIES;
    tries++
  ) {
    result = await runWhisper(env, ledger, input);
  }
  if (!result.ok) return refuse(result.error);
  const finished = finishTranscript(result.recognition, vocabulary.corrections, false);
  return ledger.finishJob(
    deviceId,
    id,
    finished.kind === "words"
      ? {
          status: "done",
          transcript: finished.text,
          heldTranscript: null,
          lastError: null,
          elsewhere: false,
        }
      : {
          status: "failed",
          transcript: null,
          heldTranscript: finished.text,
          lastError: UNCLEAR_MESSAGE,
          elsewhere: false,
        },
    Date.now(),
  );
}

/** A phone with its device token, speaking the job calls of a host's voice service. */
async function deviceRoute(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  ledger: DurableObjectStub<Ledger>,
  deviceId: string,
  match: Match,
): Promise<Response> {
  const action = match.route.action;
  const id = match.param ?? "";
  const now = Date.now();
  if (action !== "job.info" && !isValidJobId(id)) return bad("not-found", 404);
  switch (action) {
    case "job.info":
      return json({ environmentId: "cloud" });
    case "job.upload":
      return uploadJob(request, env, ctx, ledger, deviceId, id, now);
    case "job.read":
    // Nothing here sends a message, so there is nothing to keep from sending.
    case "job.claim": {
      const job = await ledger.job(deviceId, id);
      return job ? json(publicJob(job, now)) : bad("not-found", 404);
    }
    case "job.ack":
      await ledger.forgetJob(deviceId, id);
      return json({ ok: true });
    case "job.retry": {
      const job = await ledger.retryJob(deviceId, id, now);
      return job ? json(publicJob(job, now)) : bad("not-found", 404);
    }
    default:
      return bad("not-found", 404);
  }
}

async function uploadJob(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  ledger: DurableObjectStub<Ledger>,
  deviceId: string,
  id: string,
  now: number,
): Promise<Response> {
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > MAX_DIRECT_AUDIO_BYTES + 300 * 1024) {
    // Read as accepted, so the phone's upload stops retrying; the job sends it to a host.
    const begun = await ledger.beginJob(deviceId, id, null, estimatedSeconds(length), now);
    const job = begun.started
      ? await ledger.finishJob(
          deviceId,
          id,
          {
            status: "failed",
            transcript: null,
            heldTranscript: null,
            lastError: REFUSAL_MESSAGES["too-large"],
            elsewhere: true,
          },
          now,
        )
      : begun.job;
    return json(publicJob(job ?? begun.job, now), 201);
  }
  const upload = splitUpload(new Uint8Array(await request.arrayBuffer()));
  if (!upload) return bad("invalid-upload");
  const begun = await ledger.beginJob(
    deviceId,
    id,
    upload.meta.speaker,
    estimatedSeconds(upload.audio.length),
    now,
  );
  if (!begun.started) return json(publicJob(begun.job, now), 200);
  const running = transcribeUpload(env, ledger, deviceId, id, upload.audio, upload.meta.language);
  // A phone that drops the connection still finds the words when it asks again.
  ctx.waitUntil(running.catch(() => {}));
  const job = await running;
  return json(publicJob(job ?? begun.job, Date.now()), 201);
}

async function hostRoute(
  request: Request,
  env: Env,
  ledger: DurableObjectStub<Ledger>,
  host: Extract<Actor, { kind: "host" }>,
  match: Match,
): Promise<Response> {
  switch (match.route.action) {
    case "device.issue": {
      const token = newDeviceToken();
      const label = parseDeviceLabel(await request.json().catch(() => null));
      const device = await ledger.createDevice(await sha256(token), label, host.host, Date.now());
      return json({ ...device, token }, 201);
    }
    case "device.list":
      return json({ devices: await ledger.devices() });
    case "device.revoke":
      return match.param && (await ledger.revokeDevice(match.param, Date.now()))
        ? json({ ok: true })
        : bad("not-found", 404);
    case "transcribe":
      return transcribe(request, env, ledger);
    case "analytics.forward":
      return (await forwardAnalytics(request, env.ANALYTICS)) ?? bad("not-found", 404);
    case "budget.read": {
      const day = utcDay(Date.now());
      // `days` came later (claude-watchdog#75, the Zentrale charts them); older readers ignore it.
      const [budget, days] = await Promise.all([
        ledger.budget(day, parseCap(env.DAILY_CAP_SECONDS)),
        ledger.earlierDays(day),
      ]);
      return json({ ...budget, days });
    }
    case "vocabulary.read":
      return json(await ledger.vocabulary());
    case "vocabulary.history": {
      if (match.param === "history") return json({ revisions: await ledger.history() });
      const stored = await ledger.vocabulary(Number(match.param));
      return stored ? json(stored) : bad("not-found", 404);
    }
    case "vocabulary.write": {
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body.baseRevision !== "number") return bad("baseRevision");
      const next = parseVocabulary(body);
      if (typeof next === "string") return bad(next);
      const saved = await ledger.saveVocabulary(body.baseRevision, next, parseAuthor(body.author));
      return json(saved.current, saved.ok ? 200 : 409);
    }
    default:
      return bad("not-found", 404);
  }
}

/** Builds the actor from the request's credentials; nothing else in the request names one. */
async function resolveActor(
  path: string,
  request: Request,
  env: Env,
  ledger: DurableObjectStub<Ledger>,
): Promise<{
  readonly actor: Actor;
  readonly routes: typeof ROUTES;
  readonly rest: string;
}> {
  const device = splitDevicePath(path);
  if (device) {
    const deviceId = await ledger.deviceFor(await sha256(device.token), Date.now());
    return {
      actor: deviceId ? { kind: "device", deviceId } : { kind: "anon" },
      routes: DEVICE_ROUTES,
      rest: device.rest,
    };
  }
  const host = await findHost(request.headers.get("authorization"), env);
  return {
    actor: host ? { kind: "host", host: host.host, role: host.role } : { kind: "anon" },
    routes: ROUTES,
    rest: path,
  };
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const path = new URL(request.url).pathname;
    const ledger = env.LEDGER.get(env.LEDGER.idFromName("ledger"));
    let actor: Actor = { kind: "anon" };
    let match: Match | null = null;
    try {
      const resolved =
        path === "/health"
          ? { actor, routes: ROUTES, rest: path }
          : await resolveActor(path, request, env, ledger);
      actor = resolved.actor;
      match = matchRoute(resolved.routes, request.method, resolved.rest);
      const decision = decide(actor, match);
      const line = accessLine(actor, match, decision, request.method);
      if (line) console.log(JSON.stringify(line));
      if (!decision.allow || !match) {
        return decision.allow
          ? bad("not-found", 404)
          : bad(decision.status === 401 ? "unauthorized" : "not-found", decision.status);
      }
      if (match.route.action === "health.read") return json({ ok: true });
      if (actor.kind === "device") {
        return await deviceRoute(request, env, ctx, ledger, actor.deviceId, match);
      }
      if (actor.kind === "host") return await hostRoute(request, env, ledger, actor, match);
      return bad("not-found", 404);
    } catch (error) {
      // Invocation logs are off (wrangler.jsonc), so a failure is logged here, without its URL.
      console.log(JSON.stringify(errorLine(actor, match, request.method, error)));
      return bad("internal", 500);
    }
  },
} satisfies ExportedHandler<Env>;
