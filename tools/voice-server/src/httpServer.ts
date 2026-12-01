import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";

import {
  isValidJobId,
  type Job,
  type JobMeta,
  type JobStore,
  type SendTarget,
} from "./jobStore.ts";
import type { CloudGrant } from "./cloudGrant.ts";
import type { ProgressTracker } from "./progress.ts";

const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;
const MAX_META_BYTES = 256 * 1024;
const MAX_LIVE_CHUNK_BYTES = 4 * 1024 * 1024;
const LANGUAGE_PATTERN = /^[a-z]{2,3}$|^auto$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const NEWLINE = 10;

export type LiveStream = {
  append(
    id: string,
    offset: number,
    bytes: Uint8Array,
    language: string,
  ): Promise<{ readonly accepted: boolean; readonly received: number; readonly text: string }>;
  recorded(id: string): { readonly path: string; readonly received: number } | null;
  end(id: string): Promise<void>;
};

export type HttpOptions = {
  readonly store: JobStore;
  /** Only the T3 server on this machine holds it; phones come through its `/api/voice` proxy. */
  readonly token: string;
  readonly environmentId: string;
  readonly onJobCreated: () => void;
  /** Loads the model ahead of the work; failures only cost that head start. */
  readonly warm: () => void;
  readonly live: LiveStream;
  readonly now?: () => number;
  readonly log?: (message: string) => void;
  readonly progress?: ProgressTracker;
  /** Gets the phone a token for gils-voice, so it transcribes there without a host; see cloudGrant.ts. */
  readonly cloudGrant?: (label: string) => Promise<CloudGrant>;
};

const sha256 = (value: string) => NodeCrypto.createHash("sha256").update(value).digest();

export function isAuthorized(header: string | undefined, token: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  return NodeCrypto.timingSafeEqual(sha256(header.slice("Bearer ".length)), sha256(token));
}

// One line that fits in the voice marker.
const SPEAKER_PATTERN = /^[^\]\r\n]{1,40}$/;

export function parseMeta(line: string): (JobMeta & { readonly speaker?: string }) | null {
  try {
    const value = JSON.parse(line) as Partial<JobMeta> & { readonly speaker?: unknown };
    if (value.mode !== "draft" && value.mode !== "send") return null;
    // A draft job can come from a new task, which has no thread yet.
    const threadId = typeof value.threadId === "string" ? value.threadId : "";
    if (value.mode === "send" && threadId.length === 0) return null;
    const language = typeof value.language === "string" ? value.language : "auto";
    if (!LANGUAGE_PATTERN.test(language)) return null;
    return {
      mode: value.mode,
      threadId,
      language,
      prefixText: typeof value.prefixText === "string" ? value.prefixText : "",
      ...(value.steer === true ? { steer: true } : {}),
      ...(typeof value.speaker === "string" && SPEAKER_PATTERN.test(value.speaker.trim())
        ? { speaker: value.speaker.trim() }
        : {}),
    };
  } catch {
    return null;
  }
}

export function parseSendTarget(body: string): SendTarget | null {
  try {
    const value = JSON.parse(body) as Partial<Record<keyof SendTarget, unknown>>;
    if (typeof value.threadId !== "string" || value.threadId.length === 0) return null;
    if (typeof value.prefixText !== "string" || typeof value.steer !== "boolean") return null;
    return { threadId: value.threadId, prefixText: value.prefixText, steer: value.steer };
  } catch {
    return null;
  }
}

function sendJson(response: NodeHttp.ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

function publicJob({ store, progress, now }: HttpOptions, job: Job) {
  const transcription = job.status === "transcribing" ? progress?.transcription(job.id) : null;
  const waiting = (job.status === "sending" || job.status === "queued") && job.attempts > 0;
  return {
    ...(transcription ? { progress: transcription } : {}),
    id: job.id,
    status: job.status,
    mode: job.mode,
    steer: job.steer === true,
    transcript: job.transcript,
    queuePosition: store.queuePosition(job.id),
    lastError: job.lastError,
    attempts: job.attempts,
    /** Relative, since the phone's clock is not this machine's. */
    retryInSeconds: waiting
      ? Math.max(0, Math.ceil((job.nextAttemptAt - (now ?? Date.now)()) / 1000))
      : null,
    speaker: job.speaker ?? null,
    ...(job.status === "failed" && job.elsewhere ? { elsewhere: true } : {}),
  };
}

/** What the phone says about the whole recording, so a resumed upload can be checked. */
type UploadCheck = { readonly from: number; readonly size?: number; readonly sha256?: string };

function parseUploadCheck(query: URLSearchParams): UploadCheck | null {
  const from = Number(query.get("from") ?? "0");
  const size = query.has("size") ? Number(query.get("size")) : undefined;
  const sha256 = query.get("sha256") ?? undefined;
  if (!Number.isSafeInteger(from) || from < 0) return null;
  if (size !== undefined && (!Number.isSafeInteger(size) || size < from)) return null;
  if (sha256 !== undefined && !SHA256_PATTERN.test(sha256)) return null;
  // Joining audio from two sources is only safe when the result can be verified.
  if (from > 0 && (size === undefined || sha256 === undefined)) return null;
  return { from, ...(size === undefined ? {} : { size }), ...(sha256 ? { sha256 } : {}) };
}

/**
 * Body of PUT /v1/jobs/:id is one line of JSON metadata (not headers: a typed draft can exceed
 * proxy limits), then the audio after `from`; the part before comes from the live preview.
 * The response is sent only after the audio is durably on disk.
 */
async function receiveUpload(
  request: NodeHttp.IncomingMessage,
  id: string,
  check: UploadCheck,
  options: HttpOptions,
): Promise<Job | "invalid" | "too-large" | "resume-mismatch"> {
  const { store } = options;
  const recorded = check.from > 0 ? options.live.recorded(id) : null;
  if (check.from > 0 && (!recorded || recorded.received < check.from)) return "resume-mismatch";
  const partial = await store.partialAudioPath(id);
  const output = NodeFS.createWriteStream(partial);
  const hash = NodeCrypto.createHash("sha256");
  let audioBytes = 0;
  const write = async (audio: Buffer) => {
    hash.update(audio);
    audioBytes += audio.length;
    if (check.size) options.progress?.uploadProgress(id, audioBytes, check.size);
    if (!output.write(audio)) {
      await new Promise<void>((resolve) => output.once("drain", () => resolve()));
    }
  };
  let header = Buffer.alloc(0);
  let meta: ReturnType<typeof parseMeta> = null;
  let received = 0;
  try {
    if (recorded) {
      const prefix = NodeFS.createReadStream(recorded.path, { start: 0, end: check.from - 1 });
      try {
        for await (const chunk of prefix as AsyncIterable<Buffer>) await write(chunk);
      } catch {
        // Purged or restarted between the phone's question and this upload.
        return "resume-mismatch";
      }
    }
    for await (const chunk of request as AsyncIterable<Buffer>) {
      received += chunk.length;
      if (received > MAX_UPLOAD_BYTES) return "too-large";
      let audio: Buffer = chunk;
      if (!meta) {
        header = Buffer.concat([header, chunk]);
        const newline = header.indexOf(NEWLINE);
        if (newline === -1) {
          if (header.length > MAX_META_BYTES) return "invalid";
          continue;
        }
        meta = parseMeta(header.subarray(0, newline).toString("utf8"));
        if (!meta) return "invalid";
        audio = header.subarray(newline + 1);
      }
      await write(audio);
    }
    if (!request.complete || !meta) return "invalid";
    if (
      (check.size !== undefined && audioBytes !== check.size) ||
      (check.sha256 !== undefined && hash.digest("hex") !== check.sha256)
    ) {
      return check.from > 0 ? "resume-mismatch" : "invalid";
    }
    await new Promise<void>((resolve, reject) =>
      output.end((error?: Error | null) => (error ? reject(error) : resolve())),
    );
    const handle = await NodeFSP.open(partial, "r+");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    const { speaker, ...jobMeta } = meta;
    return await store.create(id, jobMeta, partial, (options.now ?? Date.now)(), speaker);
  } finally {
    options.progress?.uploadEnded(id);
    // Destroying it with writes still queued, as a rejected upload can have, throws later.
    if (!output.writableEnded) await new Promise<void>((resolve) => output.end(() => resolve()));
    await NodeFSP.rm(partial, { force: true });
  }
}

async function readBody(
  request: NodeHttp.IncomingMessage,
  maxBytes: number,
): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) return null;
    chunks.push(chunk);
  }
  return request.complete ? Buffer.concat(chunks) : null;
}

/** PUT /v1/live/:id?offset=N appends to the preview; 409 tells the phone where to resume. */
async function receiveLiveAudio(
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  id: string,
  query: URLSearchParams,
  options: HttpOptions,
): Promise<void> {
  const offset = Number(query.get("offset"));
  const language = query.get("language") ?? "auto";
  if (!Number.isSafeInteger(offset) || offset < 0 || !LANGUAGE_PATTERN.test(language)) {
    request.resume();
    return sendJson(response, 400, { error: "invalid-live-audio" });
  }
  // The final upload ended this preview; a late chunk must not start it again.
  if (options.store.get(id)) {
    request.resume();
    return sendJson(response, 410, { error: "recording-finished" });
  }
  const bytes = await readBody(request, MAX_LIVE_CHUNK_BYTES);
  if (!bytes) return sendJson(response, 413, { error: "too-large" });
  options.warm();
  const { accepted, received, text } = await options.live.append(id, offset, bytes, language);
  sendJson(response, accepted ? 200 : 409, { received, text });
}

export function createHttpServer(options: HttpOptions): NodeHttp.Server {
  const { store } = options;
  const handle = async (
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
  ): Promise<void> => {
    if (!isAuthorized(request.headers.authorization, options.token)) {
      request.resume();
      sendJson(response, 401, { error: "unauthorized" });
      return;
    }
    const { pathname, searchParams } = new URL(request.url ?? "/", "http://localhost");
    if (request.method === "GET" && pathname === "/v1/info") {
      sendJson(response, 200, { environmentId: options.environmentId });
      return;
    }
    if (request.method === "POST" && pathname === "/v1/cloud") {
      const body = await readBody(request, MAX_META_BYTES);
      if (!options.cloudGrant) return sendJson(response, 404, { error: "not-found" });
      let label = "";
      try {
        const value = JSON.parse(body?.toString("utf8") || "{}") as { readonly label?: unknown };
        if (typeof value.label === "string") label = value.label;
      } catch {
        // A label is only for the device list.
      }
      try {
        return sendJson(response, 200, await options.cloudGrant(label));
      } catch (error) {
        options.log?.(`cloud grant failed: ${String(error)}`);
        return sendJson(response, 502, { error: "cloud-grant-failed" });
      }
    }
    const liveId = /^\/v1\/live\/([^/]+)$/.exec(pathname)?.[1];
    if (request.method === "PUT" && liveId && isValidJobId(liveId)) {
      return receiveLiveAudio(request, response, liveId, searchParams, options);
    }
    // How much of a recording the preview holds; the final upload starts after it.
    if (request.method === "GET" && liveId && isValidJobId(liveId)) {
      const recorded = store.get(liveId) ? null : options.live.recorded(liveId);
      if (!recorded) return sendJson(response, 404, { error: "not-found" });
      return sendJson(response, 200, { received: recorded.received });
    }
    const match = /^\/v1\/jobs\/([^/]+)(\/ack|\/retry|\/claim|\/send)?$/.exec(pathname);
    const id = match?.[1];
    if (!id || !isValidJobId(id)) {
      request.resume();
      sendJson(response, 404, { error: "not-found" });
      return;
    }
    const action = match?.[2];
    if (request.method === "PUT" && !action) {
      const existing = store.get(id);
      if (existing) {
        request.resume();
        sendJson(response, 200, publicJob(options, existing));
        return;
      }
      const check = parseUploadCheck(searchParams);
      if (!check) {
        request.resume();
        return sendJson(response, 400, { error: "invalid-upload" });
      }
      options.warm();
      const started = (options.now ?? Date.now)();
      const job = await receiveUpload(request, id, check, options);
      if (job === "invalid") return sendJson(response, 400, { error: "invalid-upload" });
      if (job === "too-large") return sendJson(response, 413, { error: "too-large" });
      if (job === "resume-mismatch") {
        request.resume();
        return sendJson(response, 409, { error: "resume-mismatch" });
      }
      const size = (await NodeFSP.stat(store.audioPath(id))).size;
      options.log?.(
        `received ${id}: ${size} bytes, ${check.from} of them from the live preview, in ${
          (options.now ?? Date.now)() - started
        } ms`,
      );
      await options.live.end(id);
      options.onJobCreated();
      sendJson(response, 201, publicJob(options, job));
      return;
    }
    const job = store.get(id);
    if (!job) {
      request.resume();
      // Still 404, so older phones keep reading it as "not uploaded yet".
      const upload = request.method === "GET" && !action ? options.progress?.upload(id) : null;
      sendJson(response, 404, { error: "not-found", ...(upload ? { progress: upload } : {}) });
      return;
    }
    const now = (options.now ?? Date.now)();
    if (request.method === "GET" && !action) {
      sendJson(response, 200, publicJob(options, job));
      return;
    }
    if (request.method === "POST" && action === "/ack") {
      const acknowledged = await store.update(id, { acknowledgedAt: now }, now);
      sendJson(response, 200, publicJob(options, acknowledged));
      return;
    }
    if (request.method === "POST" && action === "/claim") {
      const claimed = await store.claim(id, now);
      sendJson(response, claimed ? 200 : 409, publicJob(options, store.get(id) ?? job));
      return;
    }
    if (request.method === "POST" && action === "/send") {
      const body = await readBody(request, MAX_META_BYTES);
      const target = body && parseSendTarget(body.toString("utf8"));
      if (!target) return sendJson(response, 400, { error: "invalid-target" });
      const handed = await store.handOver(id, target, now);
      if (handed) options.onJobCreated();
      sendJson(response, handed ? 200 : 409, publicJob(options, handed ?? store.get(id) ?? job));
      return;
    }
    // A transcript is never made twice: a failed delivery or one waiting to retry sends now.
    const delivers = job.mode === "send" && job.transcript !== null && job.transcript.length > 0;
    if (
      request.method === "POST" &&
      action === "/retry" &&
      (job.status === "failed" || (job.status === "sending" && delivers))
    ) {
      const retried = await store.update(
        id,
        delivers
          ? { status: "sending", attempts: 0, nextAttemptAt: 0, lastError: null }
          : {
              status: "queued",
              attempts: 0,
              nextAttemptAt: 0,
              acceptUnclear: true,
              elsewhere: false,
            },
        now,
      );
      options.onJobCreated();
      sendJson(response, 200, publicJob(options, retried));
      return;
    }
    sendJson(response, 405, { error: "method-not-allowed" });
  };

  return NodeHttp.createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      console.error("request failed", error);
      if (!response.headersSent) sendJson(response, 500, { error: "internal" });
      else response.destroy();
    });
  });
}
