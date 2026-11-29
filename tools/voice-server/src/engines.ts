import * as NodeFSP from "node:fs/promises";

import {
  type CloudConfig,
  type Config,
  DEFAULT_CLOUD_URL,
  DEFAULT_ENGINES,
  defaultTokenFile,
  type EngineName,
} from "./config.ts";
import type { Recognition, SpeechSegment, WhisperServer } from "./whisperServer.ts";

export type RecognizeRequest = {
  readonly wav: string;
  readonly language: string;
  /** The vocabulary prompt, empty for none. */
  readonly prompt: string;
  readonly audioSeconds: number;
  readonly timeoutMillis: number;
};

/** Turns a 16 kHz mono WAV into text with segment scores, or throws so the next engine runs. */
export interface Engine {
  readonly name: EngineName;
  recognize(request: RecognizeRequest): Promise<Recognition>;
}

export type Run = (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly timeoutMillis: number; readonly cwd?: string },
) => Promise<{ readonly stdout: string }>;

/** The Worker answered with an error (cap, auth, AI switched off or failing); carries its code. */
export class CloudRefusedError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status: number, detail?: string) {
    super(`gils-voice refused with ${status} ${code}${detail ? `: ${detail}` : ""}`);
    this.name = "CloudRefusedError";
    this.code = code;
    this.status = status;
  }
}

/**
 * Workers AI answers in 1-8 s for a normal clip, so one attempt waits 15 s plus a quarter of the
 * audio length. Two attempts together wait no longer than one did before the retry existed.
 */
export const cloudTimeoutMillis = (request: RecognizeRequest): number =>
  Math.min(request.timeoutMillis, Math.ceil(15_000 + request.audioSeconds * 250));

/** How often a transient cloud failure is tried again before the next engine takes over. */
export const CLOUD_RETRIES = 1;

/**
 * Workers AI fails now and then (`ai-failed`, a 5xx, a hung call, a dropped connection) and answers
 * the next call fine. Falling back at once costs a minute or more on a busy CPU-only host, so such
 * a failure is tried again. Answers the Worker means (cap, auth, AI switched off, bad request) are not.
 */
export function isTransientCloudFailure(error: unknown): boolean {
  if (error instanceof CloudRefusedError) {
    return error.status >= 500 && error.code !== "ai-unavailable";
  }
  if (error instanceof Error) {
    return (
      error.name === "TimeoutError" ||
      error.name === "AbortError" ||
      (error.name === "TypeError" && error.message === "fetch failed")
    );
  }
  return false;
}

const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);

/**
 * Workers AI whisper-large-v3-turbo through the gils-voice Worker, which holds the shared daily cap
 * and the account's AI binding, so no Cloudflare credential sits on a host. Audio goes as 32 kbit/s
 * Opus: a tenth of the WAV, and well above what speech recognition needs.
 */
export class CloudEngine implements Engine {
  readonly name = "cloud" as const;
  private readonly config: Config;
  private readonly run: Run;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  /** After a cap-reached answer, the rest of that UTC day goes straight to the next engine. */
  private capReachedOn: string | null = null;

  constructor(
    config: Config,
    run: Run,
    now: () => number = Date.now,
    log: (message: string) => void = () => {},
  ) {
    this.config = config;
    this.run = run;
    this.now = now;
    this.log = log;
  }

  private get cloud(): CloudConfig {
    return this.config.cloud ?? {};
  }

  async recognize(request: RecognizeRequest): Promise<Recognition> {
    if (this.capReachedOn === utcDay(this.now())) {
      throw new CloudRefusedError("cap-reached", 429);
    }
    const token = (
      await NodeFSP.readFile(this.cloud.tokenFile ?? defaultTokenFile(), "utf8")
    ).trim();
    const encoded = `${request.wav}.ogg`;
    try {
      await this.run(
        this.config.ffmpeg,
        ["-y", "-loglevel", "error", "-i", request.wav, "-c:a", "libopus", "-b:a", "32k", encoded],
        { timeoutMillis: 120_000 },
      );
      const audio = (await NodeFSP.readFile(encoded)).toString("base64");
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await this.transcribe(token, audio, request);
        } catch (error) {
          if (attempt >= CLOUD_RETRIES || !isTransientCloudFailure(error)) throw error;
          this.log(`cloud attempt ${attempt + 1} failed, trying again: ${String(error)}`);
        }
      }
    } finally {
      await NodeFSP.rm(encoded, { force: true });
    }
  }

  private async transcribe(
    token: string,
    audio: string,
    request: RecognizeRequest,
  ): Promise<Recognition> {
    const response = await fetch(`${this.cloud.url ?? DEFAULT_CLOUD_URL}/v1/transcribe`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        audio,
        seconds: request.audioSeconds,
        ...(request.language === "auto" ? {} : { language: request.language }),
        ...(request.prompt ? { prompt: request.prompt } : {}),
      }),
      signal: AbortSignal.timeout(cloudTimeoutMillis(request)),
    });
    const body = (await response.json().catch(() => ({}))) as {
      readonly error?: string;
      readonly detail?: string;
      readonly segments?: ReadonlyArray<SpeechSegment>;
      readonly text?: string;
    };
    if (!response.ok) {
      const code = body.error ?? "unknown";
      if (code === "cap-reached") this.capReachedOn = utcDay(this.now());
      throw new CloudRefusedError(code, response.status, body.detail);
    }
    const segments = body.segments ?? [];
    return {
      text: segments.map((segment) => segment.text).join("") || (body.text ?? ""),
      segments,
    };
  }
}

/** whisper.cpp on this host: the warm server, else the per-job CLI that needs nothing running. */
export class LocalEngine implements Engine {
  readonly name = "local" as const;
  private readonly config: Config;
  private readonly server: WhisperServer;
  private readonly run: Run;
  private readonly log: (message: string) => void;

  constructor(config: Config, server: WhisperServer, run: Run, log: (message: string) => void) {
    this.config = config;
    this.server = server;
    this.run = run;
    this.log = log;
  }

  async recognize(request: RecognizeRequest): Promise<Recognition> {
    try {
      return await this.server.recognize(request.wav, request.language, {
        timeoutMillis: request.timeoutMillis,
      });
    } catch (error) {
      this.log(`whisper-server failed, using the CLI: ${String(error)}`);
      return { text: await this.runCli(request), segments: [] };
    }
  }

  private async runCli(request: RecognizeRequest): Promise<string> {
    const outputBase = `${request.wav}.transcript`;
    try {
      await this.run(
        this.config.whisperCli,
        [
          "-m",
          this.config.model,
          "-f",
          request.wav,
          "-l",
          request.language,
          "-nt",
          "-otxt",
          "-of",
          outputBase,
          ...this.config.whisperArgs,
          ...(request.prompt ? ["--prompt", request.prompt] : []),
        ],
        { timeoutMillis: request.timeoutMillis, cwd: this.config.whisperCwd },
      );
      return await NodeFSP.readFile(`${outputBase}.txt`, "utf8");
    } finally {
      await NodeFSP.rm(`${outputBase}.txt`, { force: true });
    }
  }
}

export const engineOrder = (config: Config): ReadonlyArray<EngineName> =>
  config.engines && config.engines.length > 0 ? config.engines : DEFAULT_ENGINES;

/** The first engine that answers wins; only when all fail does the job fail (and retry later). */
export async function recognizeInOrder(
  engines: ReadonlyArray<Engine>,
  request: RecognizeRequest,
  log: (message: string) => void,
  onEngine: (engine: EngineName) => void = () => {},
): Promise<Recognition & { readonly engine: EngineName; readonly engineMillis: number }> {
  const failures: string[] = [];
  for (const engine of engines) {
    try {
      onEngine(engine.name);
      const startedAt = Date.now();
      const recognition = await engine.recognize(request);
      return { ...recognition, engine: engine.name, engineMillis: Date.now() - startedAt };
    } catch (error) {
      failures.push(`${engine.name}: ${String(error)}`);
      log(`engine ${engine.name} failed, trying the next: ${String(error)}`);
    }
  }
  throw new Error(`every engine failed (${failures.join("; ")})`);
}
