import {
  VoiceTranscriptionError,
  type PreparedVoiceTranscription,
  type VoiceRecorder,
  type VoiceStreamingSession,
  type VoiceInputErrorCode,
  type VoiceTranscriptionOptions,
} from "@t3tools/client-runtime/voice-input";
import * as Schema from "effect/Schema";
import { requestMicrophone } from "./requestMicrophone";
import workletUrl from "./pcmWorklet.ts?worker&url";
import { msg } from "gt-react";
import { m } from "../i18n/messages";

const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);

// In-memory store for browser recordings so stop -> transcribe/attach skips Blob + ObjectURL + fetch copies.
const inMemoryRecordings = new Map<string, Float32Array<ArrayBuffer>>();
let nextRecordingId = 1;

function storeInMemoryRecording(chunks: readonly Float32Array<ArrayBuffer>[]): string {
  let totalSamples = 0;
  for (let i = 0; i < chunks.length; i++) totalSamples += chunks[i]!.length;
  const merged = chunks.length === 1 ? chunks[0]! : new Float32Array(totalSamples);
  if (chunks.length > 1) {
    let offset = 0;
    for (let i = 0; i < chunks.length; i++) {
      merged.set(chunks[i]!, offset);
      offset += chunks[i]!.length;
    }
  }
  const uri = `memory:t3-voice-${nextRecordingId++}`;
  inMemoryRecordings.set(uri, merged);
  return uri;
}

export async function readBrowserRecordingPcm(
  uri: string,
  signal?: AbortSignal,
): Promise<Float32Array<ArrayBuffer>> {
  const cached = inMemoryRecordings.get(uri);
  if (cached) {
    signal?.throwIfAborted();
    return cached;
  }
  const response = await fetch(uri, signal ? { signal } : undefined);
  return new Float32Array(await response.arrayBuffer());
}

function releaseRecordingUri(uri: string) {
  if (!inMemoryRecordings.delete(uri)) URL.revokeObjectURL(uri);
}

function createCaptureAudioContext(preferredSampleRate?: number): AudioContext {
  if (preferredSampleRate === undefined) return new AudioContext();
  try {
    return new AudioContext({ sampleRate: preferredSampleRate });
  } catch {
    return new AudioContext();
  }
}

type PreparedBrowserTranscription = PreparedVoiceTranscription & {
  readonly streaming?: VoiceStreamingSession & { readonly feed: (pcm: Float32Array) => void };
};

export function createBrowserPcmCapture(
  input: {
    readonly getMicrophoneId: () => string | Promise<string>;
    readonly onLevel: (level: number) => void;
    readonly onError: (message: string, code?: VoiceInputErrorCode) => void;
  },
  prepare: (
    options: VoiceTranscriptionOptions,
    canStream: () => boolean,
  ) => Promise<PreparedBrowserTranscription>,
) {
  let stream: MediaStream | undefined;
  let recordingUri: string | null = null;
  let chunks: Float32Array<ArrayBuffer>[] = [];
  let audioContext: AudioContext | undefined;
  let worklet: AudioWorkletNode | undefined;
  let signal: AbortSignal | undefined;
  let stopAcceptingAudio: (() => void) | undefined;
  let feed: ((pcm: Float32Array) => void) | undefined;
  let stopped:
    | { readonly resolve: () => void; readonly reject: (error: Error) => void }
    | undefined;

  const cleanupCapture = () => {
    worklet?.disconnect();
    worklet?.port.close();
    worklet = undefined;
    stream?.getTracks().forEach((track) => track.stop());
    stream = undefined;
    void audioContext?.close();
    audioContext = undefined;
    stopped?.resolve();
    stopped = undefined;
    chunks = [];
    stopAcceptingAudio?.();
    stopAcceptingAudio = undefined;
    feed = undefined;
    input.onLevel(0);
  };

  const recorder: VoiceRecorder = {
    get uri() {
      return recordingUri;
    },
    prepareToRecordAsync: async (captureSignal = signal) => {
      if (!captureSignal) throw new Error(m(msg("Voice transcription is not prepared.")));
      signal = captureSignal;
      captureSignal.throwIfAborted();
      if (recordingUri) releaseRecordingUri(recordingUri);
      recordingUri = null;
      chunks = [];
      const microphoneId = await input.getMicrophoneId();
      captureSignal.throwIfAborted();
      const captured = await new Promise<MediaStream>((resolve, reject) => {
        const onAbort = () => reject(captureSignal.reason);
        const permission = requestMicrophone(microphoneId, captureSignal);
        captureSignal.addEventListener("abort", onAbort, { once: true });
        void permission.then(
          (media) => {
            captureSignal.removeEventListener("abort", onAbort);
            if (captureSignal.aborted) media.getTracks().forEach((track) => track.stop());
            else resolve(media);
          },
          (error: unknown) => {
            captureSignal.removeEventListener("abort", onAbort);
            reject(error);
          },
        );
      });
      if (captureSignal.aborted) {
        captured.getTracks().forEach((track) => track.stop());
        captureSignal.throwIfAborted();
      }
      stream = captured;
      const attachCaptureGraph = async (preferredSampleRate?: number) => {
        const context = createCaptureAudioContext(preferredSampleRate);
        audioContext = context;
        try {
          // Attach the MediaStream source first: Firefox rejects a 16 kHz AudioContext here when
          // the microphone runs at 44.1/48 kHz, so we can immediately retry at the default rate.
          const source = context.createMediaStreamSource(captured);
          await context.audioWorklet.addModule(workletUrl);
          captureSignal.throwIfAborted();
          const node = new AudioWorkletNode(context, "t3-pcm-capture", { channelCount: 1 });
          worklet = node;
          node.port.onmessage = ({
            data,
          }: MessageEvent<Float32Array<ArrayBuffer> | number | "stopped">) => {
            if (captureSignal.aborted) return;
            if (data === "stopped") {
              stopped?.resolve();
              return;
            }
            if (typeof data === "number") {
              input.onLevel(data);
              return;
            }
            if (feed) feed(data);
            else chunks.push(data);
          };
          node.onprocessorerror = () => {
            stopped?.reject(new Error(m(msg("Microphone processing failed."))));
            input.onError(m(msg("Microphone processing failed.")), "microphone-failed");
          };
          source.connect(node);
          // The processor emits silence, keeping the graph active without microphone playback.
          node.connect(context.destination);
          await context.resume();
          captureSignal.throwIfAborted();
        } catch (error) {
          worklet?.disconnect();
          worklet?.port.close();
          worklet = undefined;
          void context.close();
          if (audioContext === context) audioContext = undefined;
          throw error;
        }
      };
      try {
        try {
          await attachCaptureGraph(16_000);
        } catch (error) {
          if (captureSignal.aborted) throw error;
          await attachCaptureGraph();
        }
        for (const track of captured.getTracks())
          track.addEventListener(
            "ended",
            () => input.onError(m(msg("The microphone disconnected.")), "microphone-disconnected"),
            {
              once: true,
            },
          );
      } catch (error) {
        cleanupCapture();
        throw error;
      }
    },
    record: () => {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
      worklet?.port.postMessage("start");
    },
    stop: async () => {
      if (!worklet) return;
      if (signal?.aborted) {
        cleanupCapture();
        return;
      }
      const pending = new Promise<void>((resolve, reject) => {
        stopped = { resolve, reject };
      });
      const timeout = setTimeout(
        () => stopped?.reject(new Error(m(msg("Microphone capture did not stop.")))),
        5_000,
      );
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
      worklet.port.postMessage("stop");
      try {
        await pending;
        if (!feed && chunks.length) {
          recordingUri = storeInMemoryRecording(chunks);
        }
      } finally {
        clearTimeout(timeout);
        cleanupCapture();
      }
    },
  };

  return {
    recorder,
    cancelRecording: cleanupCapture,
    deleteRecording: (uri: string) => {
      releaseRecordingUri(uri);
      if (recordingUri === uri) recordingUri = null;
    },
    transcriber: {
      prepare: async (options: VoiceTranscriptionOptions): Promise<PreparedVoiceTranscription> => {
        signal = options.signal;
        let acceptingAudio = true;
        stopAcceptingAudio = () => {
          acceptingAudio = false;
        };
        const canStream = () => acceptingAudio && !options.signal.aborted;
        let streaming: VoiceStreamingSession | undefined;
        let destination: PreparedBrowserTranscription | undefined;
        const pending = prepare(options, canStream)
          .then((prepared) => {
            options.signal.throwIfAborted();
            destination = prepared;
            if (canStream() && prepared.streaming) {
              streaming = prepared.streaming;
              feed = prepared.streaming.feed;
              for (const chunk of chunks) feed(chunk);
              chunks = [];
            }
            return prepared;
          })
          .catch((cause: unknown) => {
            const error = new VoiceTranscriptionError({
              code: "preparation-failed",
              message: isVoiceTranscriptionError(cause)
                ? cause.message
                : m(msg("Could not prepare voice transcription.")),
              cause,
            });
            if (canStream()) input.onError(error.message);
            throw error;
          });
        void pending.catch(() => {});
        return {
          get locale() {
            return destination?.locale ?? "auto";
          },
          get streaming() {
            return streaming;
          },
          async transcribe(uri, transcriptionOptions) {
            const prepared = await pending;
            return prepared.transcribe(uri, transcriptionOptions);
          },
        };
      },
    },
  };
}
