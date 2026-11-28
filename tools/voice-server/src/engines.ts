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

/** The Worker said no on purpose (cap, auth, AI switched off); carries its error code. */
export class CloudRefusedError extends Error {
  readonly code: string;
  constructor(code: string, status: number) {
    super(`gils-voice refused with ${status} ${code}`);
    this.name = "CloudRefusedError";
    this.code = code;
  }
}

/** Workers AI answers in seconds; a hung call must not hold the local fallback back for long. */
export const cloudTimeoutMillis = (request: RecognizeRequest): number =>
  Math.min(request.timeoutMillis, Math.ceil(30_000 + request.audioSeconds * 500));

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
  /** After a cap-reached answer, the rest of that UTC day goes straight to the next engine. */
  private capReachedOn: string | null = null;

  constructor(config: Config, run: Run, now: () => number = Date.now) {
    this.config = config;
    this.run = run;
    this.now = now;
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
        readonly segments?: ReadonlyArray<SpeechSegment>;
        readonly text?: string;
      };
      if (!response.ok) {
        const code = body.error ?? "unknown";
        if (code === "cap-reached") this.capReachedOn = utcDay(this.now());
        throw new CloudRefusedError(code, response.status);
      }
      const segments = body.segments ?? [];
      return {
        text: segments.map((segment) => segment.text).join("") || (body.text ?? ""),
        segments,
      };
    } finally {
      await NodeFSP.rm(encoded, { force: true });
    }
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
): Promise<Recognition & { readonly engine: EngineName }> {
  const failures: string[] = [];
  for (const engine of engines) {
    try {
      return { ...(await engine.recognize(request)), engine: engine.name };
    } catch (error) {
      failures.push(`${engine.name}: ${String(error)}`);
      log(`engine ${engine.name} failed, trying the next: ${String(error)}`);
    }
  }
  throw new Error(`every engine failed (${failures.join("; ")})`);
}
