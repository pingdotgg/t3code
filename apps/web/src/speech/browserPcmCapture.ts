import {
  VoiceTranscriptionError,
  type PreparedVoiceTranscription,
  type VoiceRecorder,
  type VoiceStreamingSession,
  type VoiceInputFailure,
  type VoiceTranscriptionOptions,
} from "@t3tools/client-runtime/voice-input";
import * as Schema from "effect/Schema";
import { requestMicrophone } from "./requestMicrophone";
import workletUrl from "./pcmWorklet.ts?worker&url";
import { msg } from "gt-react";
import {
  messageFromError,
  translatableError,
  translatableMessage,
} from "@t3tools/client-runtime/errors";

const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);

type PreparedBrowserTranscription = PreparedVoiceTranscription & {
  readonly streaming?: VoiceStreamingSession & { readonly feed: (pcm: Float32Array) => void };
};

export type MicrophoneWarmup = {
  readonly cancel: () => void;
  readonly press: () => Promise<void>;
};

function openMicrophone(getMicrophoneId: () => string | Promise<string>, hover?: AbortController) {
  const controller = new AbortController();
  const { signal } = controller;
  const close = () => controller.abort();
  const prepare = async () => {
    if (hover) {
      signal.addEventListener("abort", () => hover.abort(), { once: true });
      const permission = await navigator.permissions.query({
        name: "microphone" as PermissionName,
      });
      if (permission.state !== "granted" || signal.aborted) {
        close();
        return null;
      }
      permission.addEventListener("change", close, { once: true, signal: hover.signal });
    }
    const microphoneId = await getMicrophoneId();
    signal.throwIfAborted();
    const captured = await requestMicrophone(microphoneId, signal);
    const stop = () => captured.getTracks().forEach((track) => track.stop());
    if (signal.aborted) {
      stop();
      return null;
    }
    signal.addEventListener("abort", stop, { once: true });
    const context = new AudioContext();
    signal.addEventListener("abort", () => void context.close(), { once: true });
    await context.audioWorklet.addModule(workletUrl);
    signal.throwIfAborted();
    const node = new AudioWorkletNode(context, "t3-pcm-capture", {
      channelCount: 1,
      processorOptions: { prewarm: Boolean(hover) },
    });
    signal.addEventListener(
      "abort",
      () => {
        node.disconnect();
        node.port.close();
      },
      { once: true },
    );
    if (hover) {
      node.onprocessorerror = close;
      for (const track of captured.getTracks())
        track.addEventListener("ended", close, { signal: hover.signal });
    }
    context.createMediaStreamSource(captured).connect(node);
    // The processor emits silence, keeping the graph active without microphone playback.
    node.connect(context.destination);
    return { captured, node, context };
  };
  const ready = prepare().catch((error: unknown) => {
    close();
    if (hover) return null;
    throw error;
  });
  return { ready, close, signal };
}

export function createBrowserPcmCapture(
  input: {
    readonly getMicrophoneId: () => string | Promise<string>;
    readonly onLevel: (level: number) => void;
    readonly onError: (failure: VoiceInputFailure) => void;
  },
  prepare: (
    options: VoiceTranscriptionOptions,
    canStream: () => boolean,
    /** Settles once audio flows, or once it never will; `canStream` tells which. */
    recording: Promise<void>,
  ) => Promise<PreparedBrowserTranscription>,
) {
  let pressed: ReturnType<typeof openMicrophone> | undefined;
  let microphone: ReturnType<typeof openMicrophone> | undefined;
  let recordingUri: string | null = null;
  let chunks: Float32Array<ArrayBuffer>[] = [];
  let worklet: AudioWorkletNode | undefined;
  let signal: AbortSignal | undefined;
  let stopAcceptingAudio: (() => void) | undefined;
  let feed: ((pcm: Float32Array) => void) | undefined;
  let recordingStarted: (() => void) | undefined;
  let stopped:
    | { readonly resolve: () => void; readonly reject: (error: Error) => void }
    | undefined;

  const cleanupCapture = () => {
    microphone?.close();
    microphone = undefined;
    worklet = undefined;
    stopped?.resolve();
    stopped = undefined;
    chunks = [];
    stopAcceptingAudio?.();
    stopAcceptingAudio = undefined;
    feed = undefined;
    recordingStarted?.();
    recordingStarted = undefined;
    input.onLevel(0);
  };

  const recorder: VoiceRecorder = {
    get uri() {
      return recordingUri;
    },
    prepareToRecordAsync: async (captureSignal = signal) => {
      if (!captureSignal) throw translatableError(msg("Voice transcription is not prepared."));
      signal = captureSignal;
      captureSignal.throwIfAborted();
      if (recordingUri) URL.revokeObjectURL(recordingUri);
      recordingUri = null;
      chunks = [];
      microphone = pressed ?? openMicrophone(input.getMicrophoneId);
      pressed = undefined;
      const aborted = Promise.withResolvers<never>();
      const onAbort = () => aborted.reject(captureSignal.reason);
      captureSignal.addEventListener("abort", onAbort, { once: true });
      try {
        let graph = await Promise.race([microphone.ready, aborted.promise]);
        captureSignal.throwIfAborted();
        if (!graph || microphone.signal.aborted) {
          microphone.close();
          microphone = openMicrophone(input.getMicrophoneId);
          graph = await Promise.race([microphone.ready, aborted.promise]);
        }
        captureSignal.throwIfAborted();
        if (!graph) throw translatableError(msg("Microphone processing failed."));
        const { captured, node, context } = graph;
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
          const error = translatableError(msg("Microphone processing failed."));
          stopped?.reject(error);
          input.onError({ ...messageFromError(error), code: "microphone-failed" });
        };
        for (const track of captured.getTracks())
          track.addEventListener(
            "ended",
            () =>
              input.onError({
                ...translatableMessage(msg("The microphone disconnected.")),
                code: "microphone-disconnected",
              }),
            {
              once: true,
              signal: microphone.signal,
            },
          );
        await Promise.race([context.resume(), aborted.promise]);
        captureSignal.throwIfAborted();
      } catch (error) {
        cleanupCapture();
        throw error;
      } finally {
        captureSignal.removeEventListener("abort", onAbort);
      }
    },
    record: () => {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
      worklet?.port.postMessage("start");
      recordingStarted?.();
      recordingStarted = undefined;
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
        () => stopped?.reject(translatableError(msg("Microphone capture did not stop."))),
        5_000,
      );
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
      worklet.port.postMessage("stop");
      try {
        await pending;
        if (!feed && chunks.length) {
          const blob = new Blob(chunks, { type: "application/octet-stream" });
          recordingUri = URL.createObjectURL(blob);
        }
      } finally {
        clearTimeout(timeout);
        cleanupCapture();
      }
    },
  };

  return {
    prewarmMicrophone(start: () => Promise<void>, view: Window): MicrophoneWarmup {
      const hover = new AbortController();
      const warm = openMicrophone(input.getMicrophoneId, hover);
      view.addEventListener("blur", warm.close, { signal: hover.signal });
      view.addEventListener("pagehide", warm.close, { signal: hover.signal });
      view.document.addEventListener("visibilitychange", warm.close, { signal: hover.signal });
      return {
        cancel: warm.close,
        press: async () => {
          hover.abort();
          pressed = warm;
          try {
            await start();
          } finally {
            if (pressed === warm) {
              pressed = undefined;
              warm.close();
            }
          }
        },
      };
    },
    recorder,
    cancelRecording: cleanupCapture,
    deleteRecording: (uri: string) => {
      URL.revokeObjectURL(uri);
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
        const recording = Promise.withResolvers<void>();
        recordingStarted = recording.resolve;
        options.signal.addEventListener("abort", () => recording.resolve(), { once: true });
        let streaming: VoiceStreamingSession | undefined;
        let destination: PreparedBrowserTranscription | undefined;
        const pending = prepare(options, canStream, recording.promise)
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
              ...(isVoiceTranscriptionError(cause)
                ? messageFromError(cause)
                : translatableMessage(msg("Could not prepare voice transcription."))),
              cause,
            });
            if (canStream()) input.onError(messageFromError(error));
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
