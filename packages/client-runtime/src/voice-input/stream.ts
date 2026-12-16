// oxlint-disable effecttsgo/global-timers -- imperative WebSocket callbacks own and clear their response deadline.
import { msg } from "gt-i18n";
import { translatableError } from "../errors/translatable.ts";
import {
  SPEECH_STREAM_MAX_CHUNK_BYTES,
  type SpeechAudioEncoding,
  SpeechStreamEvent,
  type SpeechStreamText,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { encodeSpeechPcm16 } from "@t3tools/shared/speech";

const SPEECH_STREAM_MAX_QUEUED_BYTES = 32 * 1024 * 1024;

const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(SpeechStreamEvent));

/** Audio stays bounded while the environment acknowledges a small send window. */
export function openSpeechStream(input: {
  readonly url: string;
  readonly options: SpeechTranscriptionOptions;
  /** PCM16 only when the environment's speech status advertises `supportsStreamPcm16`. */
  readonly audioEncoding?: SpeechAudioEncoding;
  /** False asks the environment to acknowledge audio without transcript text. */
  readonly partialText?: boolean;
  readonly maxQueuedBytes?: number;
  readonly signal: AbortSignal;
  readonly canSend: () => boolean;
  readonly onText: (text: SpeechStreamText) => void;
  readonly onError: (error: Error) => void;
  readonly createSocket?: (url: string) => WebSocket;
}) {
  input.signal.throwIfAborted();
  const socket = (input.createSocket ?? ((url) => new WebSocket(url)))(input.url);
  let resolveFinal!: (text: string) => void;
  let rejectFinal!: (error: Error) => void;
  const final = new Promise<string>((resolve, reject) => {
    resolveFinal = resolve;
    rejectFinal = reject;
  });
  // A capture failure can precede stop(), when nobody is awaiting the final result yet.
  void final.catch(() => undefined);
  const maxQueuedBytes = input.maxQueuedBytes ?? SPEECH_STREAM_MAX_QUEUED_BYTES;
  // Buffer raw sub-chunks and coalesce once at send time to avoid O(n^2) tail reallocations.
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  const inFlight: number[] = [];
  let finishing = false;
  let finishSent = false;
  let closed = false;
  let isReady = false;
  let revision = -1;
  let timer: ReturnType<typeof setTimeout>;
  const cleanup = () => {
    clearTimeout(timer);
    input.signal.removeEventListener("abort", abort);
    pending = [];
    pendingBytes = 0;
  };
  const takeChunk = (): Uint8Array<ArrayBuffer> | undefined => {
    if (pendingBytes === 0) return undefined;
    const first = pending[0]!;
    if (pending.length === 1 && first.byteLength <= SPEECH_STREAM_MAX_CHUNK_BYTES) {
      pending.length = 0;
      pendingBytes = 0;
      return first.byteOffset === 0 &&
        first.byteLength === first.buffer.byteLength &&
        first.buffer instanceof ArrayBuffer
        ? (first as Uint8Array<ArrayBuffer>)
        : first.slice();
    }
    const size = Math.min(pendingBytes, SPEECH_STREAM_MAX_CHUNK_BYTES);
    const out = new Uint8Array(size);
    let written = 0;
    while (written < size && pending.length > 0) {
      const head = pending[0]!;
      const take = Math.min(head.byteLength, size - written);
      out.set(head.subarray(0, take), written);
      written += take;
      if (take === head.byteLength) pending.shift();
      else pending[0] = head.subarray(take);
    }
    pendingBytes -= written;
    return out;
  };
  const fail = (error: Error, notify = true) => {
    if (closed) return;
    closed = true;
    cleanup();
    rejectFinal(error);
    socket.close();
    if (notify) input.onError(error);
  };
  const armTimeout = () => {
    clearTimeout(timer);
    timer = setTimeout(
      () => fail(translatableError(msg("Live transcription stopped responding."))),
      120_000,
    );
  };
  const abort = () => fail(translatableError(msg("Voice transcription was cancelled.")), false);
  const pump = () => {
    if (!isReady || closed || finishSent) return;
    if (!input.canSend()) return fail(translatableError(msg("Voice consent was revoked.")));
    while (inFlight.length < 2 && pendingBytes > 0) {
      const chunk = takeChunk()!;
      inFlight.push(chunk.byteLength);
      socket.send(chunk);
      armTimeout();
    }
    // The environment handles frames in order, so finish follows the last audio at once
    // instead of a round trip later.
    if (finishing && pendingBytes === 0) {
      finishSent = true;
      socket.send(JSON.stringify({ type: "finish" }));
      armTimeout();
    }
  };
  socket.addEventListener("open", () => {
    if (!input.canSend()) return fail(translatableError(msg("Voice consent was revoked.")));
    if (!closed)
      socket.send(
        JSON.stringify({
          type: "start",
          options: input.options,
          ...(input.audioEncoding === "pcm16" ? { audioEncoding: "pcm16" } : {}),
          ...(input.partialText === false ? { partialText: false } : {}),
        }),
      );
  });
  socket.addEventListener("message", (event) => {
    if (closed) return;
    if (!input.canSend()) return fail(translatableError(msg("Voice consent was revoked.")));
    try {
      const message = decodeEvent(event.data);
      switch (message.type) {
        case "ready":
          if (isReady) throw translatableError(msg("Unexpected speech stream response."));
          isReady = true;
          clearTimeout(timer);
          pump();
          break;
        case "update":
          if (!inFlight.length || message.revision < revision)
            throw translatableError(msg("Unexpected speech stream response."));
          revision = message.revision;
          inFlight.shift();
          clearTimeout(timer);
          if (message.text) input.onText(message.text);
          pump();
          if (inFlight.length || finishSent) armTimeout();
          break;
        case "finished":
          if (!finishSent) throw translatableError(msg("Unexpected speech stream response."));
          closed = true;
          cleanup();
          resolveFinal(message.text);
          socket.close();
          break;
        case "error":
          fail(new Error(message.message));
      }
    } catch (error) {
      fail(
        error instanceof Error ? error : translatableError(msg("Invalid speech stream response.")),
      );
    }
  });
  socket.addEventListener("close", () =>
    fail(translatableError(msg("The voice connection closed. Please record again."))),
  );
  socket.addEventListener("error", () =>
    fail(translatableError(msg("Could not connect to live transcription."))),
  );
  input.signal.addEventListener("abort", abort, { once: true });
  armTimeout();
  if (input.signal.aborted) abort();
  return {
    feed: (pcm: Float32Array) => {
      if (closed || finishing) return;
      const bytes =
        input.audioEncoding === "pcm16"
          ? encodeSpeechPcm16(pcm)
          : new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength).slice();
      if (pendingBytes + bytes.byteLength > maxQueuedBytes) {
        fail(
          translatableError(
            msg(
              "Live transcription fell behind. Stop and try again, or turn off streaming transcription.",
            ),
          ),
        );
        return;
      }
      if (bytes.byteLength > 0) {
        pending.push(bytes);
        pendingBytes += bytes.byteLength;
      }
      try {
        pump();
      } catch {
        fail(translatableError(msg("Could not send microphone audio.")));
      }
    },
    finish: () => {
      finishing = true;
      try {
        pump();
      } catch {
        fail(translatableError(msg("Could not finish live transcription.")));
      }
      return final;
    },
    cancel: abort,
  };
}
