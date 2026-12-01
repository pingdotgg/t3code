import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";

import { type Config, whisperTool } from "./config.ts";
import { type Engine, recognizeInOrder } from "./engines.ts";
import type { Job, JobStore } from "./jobStore.ts";
import type { ProgressTracker } from "./progress.ts";
import { correctTranscript, readVocabulary } from "./vocabulary.ts";
import type { SpeechSegment } from "./whisperServer.ts";
import {
  type ThreadSender,
  type Transcriber,
  UnclearRecordingError,
  UndeliverableError,
} from "./worker.ts";

type RunOptions = {
  readonly timeoutMillis: number;
  readonly stdin?: string;
  readonly cwd?: string;
};

/**
 * Node only starts a .cmd shim through cmd.exe. Quoting each argument ourselves keeps
 * cmd's metacharacters inert; what quotes cannot protect is refused instead.
 */
export function spawnArgs(
  command: string,
  args: ReadonlyArray<string>,
): { readonly file: string; readonly args: ReadonlyArray<string>; readonly verbatim: boolean } {
  if (!/\.(cmd|bat)$/i.test(command)) {
    return { file: command, args, verbatim: false };
  }
  for (const value of [command, ...args]) {
    if (/["%!\r\n]/.test(value)) throw new Error(`Unsafe argument for cmd.exe: ${value}`);
  }
  const line = [command, ...args].map((value) => `"${value}"`).join(" ");
  return { file: "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], verbatim: true };
}

export function run(
  command: string,
  args: ReadonlyArray<string>,
  options: RunOptions,
): Promise<{ readonly stdout: string }> {
  return new Promise((resolve, reject) => {
    const spawned = spawnArgs(command, args);
    const child = NodeChildProcess.spawn(spawned.file, spawned.args, {
      cwd: options.cwd,
      windowsVerbatimArguments: spawned.verbatim,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill(), options.timeoutMillis);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout });
      else reject(new Error(`${command} exited with ${code}: ${stderr.slice(-400)}`));
    });
    // A child that exits before reading stdin (missing library, bad flag) must fail the call, not
    // crash the service with an unhandled EPIPE; "close" above reports its exit code.
    child.stdin.on("error", () => {});
    child.stdin.end(options.stdin ?? "");
  });
}

const SPEECH_SEGMENTS = /Detected ([0-9]+) speech segments/;

/** Anything but a clear zero counts as speech: a stray transcript beats lost words. */
export const foundNoSpeech = (vadOutput: string): boolean =>
  SPEECH_SEGMENTS.exec(vadOutput)?.[1] === "0";

/** Skipping after the input lets ffmpeg count samples; raw ADTS has no index to seek by. */
export const decodeToWav = (
  config: Config,
  audio: string,
  wav: string,
  startSeconds = 0,
): Promise<unknown> =>
  run(
    config.ffmpeg,
    [
      "-y",
      "-loglevel",
      "error",
      "-i",
      audio,
      "-ss",
      String(startSeconds),
      "-ar",
      "16000",
      "-ac",
      "1",
      wav,
    ],
    { timeoutMillis: 120_000 },
  );

/**
 * Whisper invents subtitle credits for silence. VAD only gates the run, because
 * whisper's own --vad drops words next to its cut points.
 */
export async function isSilent(config: Config, wav: string): Promise<boolean> {
  if (!config.vadModel) return false;
  const tool = whisperTool(config, "whisper-vad-speech-segments");
  const { stdout } = await run(tool, ["-vm", config.vadModel, "-f", wav, "--no-prints"], {
    timeoutMillis: 60_000,
    cwd: config.whisperCwd,
  }).catch(() => ({ stdout: "" }));
  return foundNoSpeech(stdout);
}

/** Thresholds from real recordings: a muffled or distant mic sat below both, clear speech above. */
const UNCLEAR_MEAN_LOGPROB = -0.5;
const UNCLEAR_WORST_SEGMENT_LOGPROB = -0.9;

/** Whisper always writes something; this catches the words it was guessing. */
export function soundsUnclear(segments: ReadonlyArray<SpeechSegment>): boolean {
  const scored = segments.flatMap(({ start, end, avg_logprob }) =>
    avg_logprob === undefined ? [] : [{ seconds: end - start, logprob: avg_logprob }],
  );
  const seconds = scored.reduce((sum, segment) => sum + segment.seconds, 0);
  if (seconds <= 0) return false;
  const mean =
    scored.reduce((sum, segment) => sum + segment.logprob * segment.seconds, 0) / seconds;
  const worst = Math.min(...scored.map((segment) => segment.logprob));
  return mean < UNCLEAR_MEAN_LOGPROB && worst < UNCLEAR_WORST_SEGMENT_LOGPROB;
}

/** Lines are whisper segments: they keep their own leading space and can split a word. */
const singleLine = (text: string) =>
  text
    .split(/[\r\n]+/)
    .join("")
    .trim();

/** Timers reject a fractional delay, and audio length rarely is a whole number. */
export const transcriptionTimeoutMillis = (audioSeconds: number) =>
  Math.max(120_000, Math.ceil(audioSeconds * 3_000));

/**
 * Runs the engines in order (cloud first by default). The quality gates stay here, the same for
 * every engine: the Silero gate against invented text on silence, and the "mostly guessed" check.
 */
export class WhisperTranscriber implements Transcriber {
  private readonly config: Config;
  private readonly store: JobStore;
  private readonly engines: ReadonlyArray<Engine>;
  private readonly log: (message: string) => void;
  private readonly progress: ProgressTracker | null;

  constructor(
    config: Config,
    store: JobStore,
    engines: ReadonlyArray<Engine>,
    log: (message: string) => void,
    progress: ProgressTracker | null = null,
  ) {
    this.config = config;
    this.store = store;
    this.engines = engines;
    this.log = log;
    this.progress = progress;
  }

  get cloudOnly(): boolean {
    return this.engines.every((engine) => engine.name === "cloud");
  }

  async transcribe(job: Job): Promise<string> {
    const wav = this.store.workPath(job.id, "audio.wav");
    try {
      // The length is guessed from the upload until the WAV says it exactly.
      this.progress?.transcriptionStarted(job.id, await this.uploadedSeconds(job.id));
      await decodeToWav(this.config, this.store.audioPath(job.id), wav);
      const { size } = await NodeFSP.stat(wav);
      const audioSeconds = size / 32_000;
      this.progress?.audioMeasured(job.id, audioSeconds);
      // Generous: a slow run is fine, only a hung process must not block the queue forever.
      const timeoutMillis = transcriptionTimeoutMillis(audioSeconds);
      const startedAt = Date.now();
      // Silence never reaches an engine: no invented text, and no cloud minutes spent on it.
      if (await isSilent(this.config, wav)) return "";
      const recognition = await recognizeInOrder(
        this.engines,
        {
          wav,
          language: job.language,
          prompt: readVocabulary().prompt,
          audioSeconds,
          timeoutMillis,
        },
        this.log,
        (engine) => this.progress?.engineStarted(job.id, engine),
      );
      void this.progress
        ?.learn(recognition.engine, audioSeconds, recognition.engineMillis)
        .catch((error: unknown) => this.log(`saving the engine speed failed: ${String(error)}`));
      this.log(
        `transcribed ${Math.round(audioSeconds)} s of audio with ${recognition.engine} in ${Date.now() - startedAt} ms`,
      );
      if (!job.acceptUnclear && soundsUnclear(recognition.segments)) {
        throw new UnclearRecordingError();
      }
      return correctTranscript(singleLine(recognition.text));
    } finally {
      this.progress?.transcriptionEnded(job.id);
      await NodeFSP.rm(wav, { force: true });
    }
  }

  /** The phone's AAC comes to about 6 kB a second; close enough until the WAV is decoded. */
  /** Decoding plus local and cloud engines each at their limit, from a generous guess of the length. */
  async deadlineMillis(job: Job): Promise<number> {
    const guessedSeconds = (await this.uploadedSeconds(job.id)) * 1.5;
    return 5 * 60_000 + 2 * transcriptionTimeoutMillis(guessedSeconds);
  }

  private async uploadedSeconds(id: string): Promise<number> {
    const { size } = await NodeFSP.stat(this.store.audioPath(id)).catch(() => ({ size: 0 }));
    return size / 6_000;
  }
}

/**
 * Thread ids of MCP-launched threads carry percent-encoded parts (`thread:project:mcp%3A…`).
 * No leading "-", so an id is never read as a CLI option; cmd.exe refuses "%" on its own.
 */
const THREAD_ID_PATTERN = /^[A-Za-z0-9_.:%][A-Za-z0-9_.:%-]{0,255}$/;
export const isSendableThreadId = (threadId: string) => THREAD_ID_PATTERN.test(threadId);

/**
 * The CLI files messages under "agent"; clients show this prefix as the user's own words and hide
 * the name, which is there for the agent. The same text as in packages/client-runtime.
 */
export const voiceMessagePrefix = (speaker?: string) =>
  speaker ? `[Voice message from ${speaker}]\n\n` : "[Voice message]\n\n";

/** Uses T3's own CLI: a busy thread gets the message as its next turn, unless it steers. */
export class T3CliSender implements ThreadSender {
  private readonly config: Config;

  constructor(config: Config) {
    this.config = config;
  }

  async send(threadId: string, text: string, speaker?: string, steer = false): Promise<void> {
    this.assertThreadId(threadId);
    // "auto" steers a running turn and starts an idle thread; queueing is the CLI's default.
    const mode = steer ? ["--mode", "auto"] : [];
    await run(this.config.t3Command, ["thread", "send", threadId, "-", ...mode], {
      stdin: `${voiceMessagePrefix(speaker)}${text}`,
      timeoutMillis: 120_000,
    });
  }

  async hasMessage(threadId: string, text: string): Promise<boolean> {
    this.assertThreadId(threadId);
    const { stdout } = await run(
      this.config.t3Command,
      ["thread", "show", threadId, "--json", "--messages", "50"],
      { timeoutMillis: 60_000 },
    );
    return stdout.includes(JSON.stringify(text).slice(1, -1));
  }

  private assertThreadId(threadId: string): void {
    if (!isSendableThreadId(threadId)) {
      throw new UndeliverableError("This service cannot address the chat's thread id.");
    }
  }
}
