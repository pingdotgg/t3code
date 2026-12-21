// oxlint-disable effecttsgo/node-builtin-import -- native inference and IPC cleanup need killable Promise boundaries outside the Effect runtime.
import * as NodeChildProcess from "node:child_process";
import {
  bindAudioCpp,
  type AudioCppAlignedWord,
  type AudioCppAudio,
  type AudioCppSynthesisRequest,
} from "@t3tools/audio-cpp";
import { isStandaloneExecutable, runtimeModuleUrl } from "@t3tools/shared/standaloneExecutable";
import {
  ENCODE_SLICE_SAMPLES,
  mp3Kbps,
  pcm16Mono,
  peakLimiter,
  splitAtPunctuation,
  wavAudio,
} from "./synthesisAudio.ts";
import { rawAsset } from "../rawAsset.ts";

const entry =
  `  const bindAudioCpp = ${bindAudioCpp.toString()};
  const pcm16Mono = ${pcm16Mono.toString()};
  const peakLimiter = ${peakLimiter.toString()};
  const mp3Kbps = ${mp3Kbps.toString()};
  const splitAtPunctuation = ${splitAtPunctuation.toString()};
  const wavAudio = ${wavAudio.toString()};
  const ENCODE_SLICE_SAMPLES = ${ENCODE_SLICE_SAMPLES};
` + rawAsset("speech/synthesis.raw.mjs");

export async function runLocalSynthesisWorker() {
  if (!process.send) throw new Error("Speech workers require an IPC channel.");
  const run = new Function("baseUrl", `return (async () => {${entry}})();`) as (
    baseUrl: string,
  ) => Promise<void>;
  await run(runtimeModuleUrl(import.meta.url));
}

const workerArgs = () =>
  isStandaloneExecutable()
    ? ["__speech-worker", "synthesis"]
    : [
        "--input-type=module",
        "-e",
        `const baseUrl = ${JSON.stringify(runtimeModuleUrl(import.meta.url))};${entry}`,
      ];

type Reply = {
  readonly type: "t3-synthesis-reply";
  readonly ok: boolean;
  readonly error?: string;
  readonly backend?: string;
  readonly languages?: unknown;
  readonly words?: unknown;
};

/** UTF-16 offsets of the request text that a part of the audio speaks. */
export type SpeechSpan = { readonly start: number; readonly end: number };

export type LocalSynthesisModel = Awaited<ReturnType<typeof loadLocalSynthesisModel>>;
export type LocalAlignmentModel = Awaited<ReturnType<typeof loadLocalAlignmentModel>>;

export type LocalSynthesisRequest = Omit<AudioCppSynthesisRequest, "voiceAudio" | "text"> & {
  /** The text in lines, each spoken in one pass and tagged with where it sits in the request. */
  readonly lines: ReadonlyArray<SpeechSpan & { readonly text: string }>;
  /** A 16-bit PCM WAV of the speaker a voice-cloning model imitates. */
  readonly voiceClip?: string;
};

type WorkerOptions = {
  readonly libraryPath: string;
  /** Falls back to the CPU when the backend has no device here. */
  readonly backend: string;
  readonly modelPath: string;
  /** Extra environment for the worker, such as where a model's eSpeak data lives. */
  readonly env?: Readonly<Record<string, string>>;
  readonly threads: number;
  readonly signal: AbortSignal;
};

/** An isolated worker process that answers one request at a time; aborting `signal` kills it. */
function startWorker(options: WorkerOptions) {
  options.signal.throwIfAborted();
  const child = NodeChildProcess.spawn(process.execPath, workerArgs(), {
    stdio: ["ignore", "ignore", "inherit", "ipc"],
    serialization: "advanced",
    env: { ...process.env, ...options.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  let alive = true;
  let pending: ReturnType<typeof Promise.withResolvers<Reply>> | undefined;
  const receivers: {
    bytes?: ((bytes: Uint8Array) => void) | undefined;
    pcm?: ((pcm: Int16Array, rate: number, span: SpeechSpan) => void) | undefined;
  } = {};
  const exited = Promise.withResolvers<void>();
  const fail = (error: Error) => {
    alive = false;
    pending?.reject(error);
    pending = undefined;
  };
  child.on("error", (error) => {
    fail(error);
    exited.resolve();
  });
  child.on("exit", (code, exitSignal) => {
    fail(new Error(`Speech process exited (${exitSignal ?? code}).`));
    options.signal.removeEventListener("abort", stop);
    exited.resolve();
  });
  child.on("message", (message: unknown) => {
    if (typeof message !== "object" || message === null || !("type" in message)) return;
    if (message.type === "t3-synthesis-chunk") {
      if ("bytes" in message && message.bytes instanceof Uint8Array)
        receivers.bytes?.(message.bytes);
      return;
    }
    if (message.type === "t3-synthesis-pcm") {
      if (
        "pcm" in message &&
        message.pcm instanceof Int16Array &&
        "rate" in message &&
        typeof message.rate === "number" &&
        "span" in message &&
        typeof message.span === "object" &&
        message.span !== null &&
        "start" in message.span &&
        typeof message.span.start === "number" &&
        "end" in message.span &&
        typeof message.span.end === "number"
      )
        receivers.pcm?.(message.pcm, message.rate, {
          start: message.span.start,
          end: message.span.end,
        });
      return;
    }
    if (message.type !== "t3-synthesis-reply") return;
    const reply = message as Reply;
    const request = pending;
    pending = undefined;
    if (reply.ok) request?.resolve(reply);
    else request?.reject(new Error(reply.error ?? "The speech process failed."));
  });
  function stop() {
    fail(new Error("Speech process stopped."));
    // Never call native dispose while inference is active. The OS owns cleanup of the isolated process.
    child.kill("SIGKILL");
  }
  options.signal.addEventListener("abort", stop, { once: true });
  const send = (message: object) => {
    if (!alive) return Promise.reject(new Error("Speech process stopped."));
    if (pending) return Promise.reject(new Error("Speech process is busy."));
    const request = Promise.withResolvers<Reply>();
    pending = request;
    child.send(message, (error) => {
      if (error) {
        request.reject(error);
        if (pending === request) pending = undefined;
      }
    });
    return request.promise;
  };
  const dispose = async () => {
    stop();
    await exited.promise;
  };
  const load = async (kind: "load" | "loadAligner") => {
    try {
      return await send({
        kind,
        libraryPath: options.libraryPath,
        backend: options.backend,
        modelPath: options.modelPath,
        threads: options.threads,
      });
    } catch (error) {
      await dispose();
      throw error;
    }
  };
  return {
    child,
    receivers,
    send,
    load,
    dispose,
    isAlive: () => alive,
  };
}

/** Loads a speech model in an isolated process; aborting `signal` kills it, even mid-synthesis. */
export async function loadLocalSynthesisModel(options: WorkerOptions) {
  const worker = startWorker(options);
  const loaded = await worker.load("load");
  return {
    backend: loaded.backend ?? "unknown",
    languages: Array.isArray(loaded.languages)
      ? loaded.languages.filter((language): language is string => typeof language === "string")
      : [],
    get alive() {
      return worker.isAlive();
    },
    /**
     * Delivers MP3 as each line is synthesized, and the mono PCM each part was encoded from with
     * the line it speaks; resolves once the stream ends or is cancelled.
     */
    stream: async (
      request: LocalSynthesisRequest,
      onAudio: (bytes: Uint8Array) => void,
      onPcm?: (pcm: Int16Array, rate: number, span: SpeechSpan) => void,
    ) => {
      worker.receivers.bytes = onAudio;
      worker.receivers.pcm = onPcm;
      try {
        await worker.send({ kind: "synthesize", request });
      } finally {
        worker.receivers.bytes = undefined;
        worker.receivers.pcm = undefined;
      }
    },
    /** Stops after the line in progress; the pending `stream` call then resolves. */
    cancel: () => {
      if (worker.isAlive()) worker.child.send({ kind: "cancel" });
    },
    dispose: worker.dispose,
  };
}

/** Loads a forced aligner in an isolated process; aborting `signal` kills it. */
export async function loadLocalAlignmentModel(options: WorkerOptions) {
  const worker = startWorker(options);
  const loaded = await worker.load("loadAligner");
  return {
    backend: loaded.backend ?? "unknown",
    get alive() {
      return worker.isAlive();
    },
    align: async (request: {
      readonly audio: AudioCppAudio;
      readonly text: string;
      readonly language: string;
      readonly options?: Readonly<Record<string, string>>;
    }) => {
      const reply = await worker.send({ kind: "align", request });
      return (Array.isArray(reply.words) ? reply.words : []) as ReadonlyArray<AudioCppAlignedWord>;
    },
    dispose: worker.dispose,
  };
}
