import type { ComputerInputEvent } from "@t3tools/contracts/computer";
import {
  SURFACE_MEDIA_ENVELOPE_HEADER_BYTES,
  SURFACE_MEDIA_ENVELOPE_META_BYTES,
  SURFACE_MEDIA_RECORD_TYPE,
  type SurfaceMediaConfig,
  type SurfaceMediaRecordType,
  type SurfaceMediaStatus,
} from "@t3tools/contracts/surface";

export interface DecodedSurfaceMediaRecord {
  readonly type: SurfaceMediaRecordType;
  readonly generation: number;
  readonly timestampUs: bigint;
  readonly payload: Uint8Array;
}

const TEXT_DECODER = new TextDecoder();
const MAX_RECORD_BYTES = 16 * 1024 * 1024;
const INITIAL_BUFFER_CAPACITY = 64 * 1024;
const RECONNECT_INITIAL_MS = 500;
const RECONNECT_MAX_MS = 10_000;

/**
 * Stateful incremental parser for T3's versioned binary surface-media framing:
 * `u32be recordLength | u8 recordType | u32be generation | u64be timestampUs | payload`
 *
 * Uses a geometrically growing reusable backing buffer so fragmented large frames never
 * suffer quadratic copying.
 */
export class SurfaceMediaRecordParser {
  private buffer = new Uint8Array(INITIAL_BUFFER_CAPACITY);
  private length = 0;

  push(chunk: Uint8Array): ReadonlyArray<DecodedSurfaceMediaRecord> {
    if (chunk.byteLength === 0) return [];
    this.append(chunk);

    const records: DecodedSurfaceMediaRecord[] = [];
    const view = new DataView(this.buffer.buffer, this.buffer.byteOffset, this.length);
    let offset = 0;

    while (offset + SURFACE_MEDIA_ENVELOPE_HEADER_BYTES <= this.length) {
      const recordLength = view.getUint32(offset, false);
      if (recordLength < SURFACE_MEDIA_ENVELOPE_META_BYTES || recordLength > MAX_RECORD_BYTES) {
        this.length = 0;
        throw new Error(`Corrupt surface media record length (${recordLength}).`);
      }
      const totalBytes = 4 + recordLength;
      if (offset + totalBytes > this.length) break;

      const type = view.getUint8(offset + 4) as SurfaceMediaRecordType;
      const generation = view.getUint32(offset + 5, false);
      const timestampUs = view.getBigUint64(offset + 9, false);
      const payloadLength = recordLength - SURFACE_MEDIA_ENVELOPE_META_BYTES;
      const payloadStart = offset + SURFACE_MEDIA_ENVELOPE_HEADER_BYTES;
      const payload = this.buffer.slice(payloadStart, payloadStart + payloadLength);
      records.push({ type, generation, timestampUs, payload });
      offset += totalBytes;
    }

    if (offset > 0) {
      const remaining = this.length - offset;
      if (remaining > 0) {
        this.buffer.copyWithin(0, offset, this.length);
      }
      this.length = remaining;
      if (remaining === 0 && this.buffer.byteLength > INITIAL_BUFFER_CAPACITY * 64) {
        this.buffer = new Uint8Array(INITIAL_BUFFER_CAPACITY);
      }
    }
    return records;
  }

  private append(chunk: Uint8Array): void {
    const needed = this.length + chunk.byteLength;
    if (needed > this.buffer.byteLength) {
      let nextCapacity = Math.max(INITIAL_BUFFER_CAPACITY, this.buffer.byteLength);
      while (nextCapacity < needed) {
        nextCapacity *= 2;
      }
      const next = new Uint8Array(nextCapacity);
      next.set(this.buffer.subarray(0, this.length), 0);
      this.buffer = next;
    }
    this.buffer.set(chunk, this.length);
    this.length = needed;
  }
}

export interface SurfaceMediaStreamCallbacks {
  readonly onConfig?: (config: SurfaceMediaConfig, generation: number) => void;
  readonly onFrame?: (frame: ImageBitmap, generation: number) => void;
  readonly onStatus?: (status: SurfaceMediaStatus, generation: number) => void;
  readonly onEnd?: (detail: string) => void;
  readonly onUnauthorized?: () => void;
  readonly onError?: (error: Error) => void;
}

const sleepAbortable = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    // oxlint-disable-next-line effecttsgo/global-timers -- Browser reconnect backoff outside Effect runtime.
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

/**
 * Connects to `/api/surface-media/stream` over streaming fetch with capped exponential reconnect
 * backoff and non-blocking latest-frame JPEG/PNG bitmap decoding.
 */
export function connectSurfaceMediaStream(
  url: string,
  callbacks: SurfaceMediaStreamCallbacks,
  options?: {
    readonly signal?: AbortSignal | undefined;
    readonly credentials?: RequestCredentials | undefined;
  },
): () => void {
  const controller = new AbortController();
  const signal = options?.signal;
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });

  let closed = false;
  let currentConfig: SurfaceMediaConfig | null = null;
  let decoding = false;
  let pendingImage: {
    readonly payload: Uint8Array;
    readonly generation: number;
    readonly mimeType: string;
  } | null = null;

  const drainImageDecode = () => {
    if (decoding || closed) return;
    const next = pendingImage;
    if (next === null) return;
    pendingImage = null;
    if (typeof createImageBitmap === "undefined") return;
    decoding = true;
    const blob = new Blob([next.payload as BlobPart], { type: next.mimeType });
    void createImageBitmap(blob)
      .then((bitmap) => {
        if (closed) {
          bitmap.close();
          return;
        }
        callbacks.onFrame?.(bitmap, next.generation);
      })
      .catch(() => {
        // Skip corrupt or aborted frame.
      })
      .finally(() => {
        decoding = false;
        if (!closed && pendingImage !== null) {
          drainImageDecode();
        }
      });
  };

  const handleRecord = (record: DecodedSurfaceMediaRecord) => {
    if (closed) return;
    switch (record.type) {
      case SURFACE_MEDIA_RECORD_TYPE.config: {
        try {
          const parsed = JSON.parse(TEXT_DECODER.decode(record.payload)) as SurfaceMediaConfig;
          currentConfig = parsed;
          callbacks.onConfig?.(parsed, record.generation);
        } catch {
          // Ignore malformed config JSON.
        }
        return;
      }
      case SURFACE_MEDIA_RECORD_TYPE.image: {
        const mimeType =
          currentConfig?.mimeType ?? (currentConfig?.codec === "jpeg" ? "image/jpeg" : "image/png");
        pendingImage = { payload: record.payload, generation: record.generation, mimeType };
        drainImageDecode();
        return;
      }
      case SURFACE_MEDIA_RECORD_TYPE.status: {
        try {
          const status = JSON.parse(TEXT_DECODER.decode(record.payload)) as SurfaceMediaStatus;
          callbacks.onStatus?.(status, record.generation);
        } catch {
          // Ignore malformed status JSON.
        }
        return;
      }
      case SURFACE_MEDIA_RECORD_TYPE.end: {
        pendingImage = null;
        let detail = "Stream ended.";
        try {
          const parsed = JSON.parse(TEXT_DECODER.decode(record.payload)) as { detail?: string };
          if (parsed.detail) detail = parsed.detail;
        } catch {
          // Keep default detail.
        }
        callbacks.onEnd?.(detail);
        return;
      }
    }
  };

  void (async () => {
    let retryDelayMs = RECONNECT_INITIAL_MS;
    while (!controller.signal.aborted) {
      let receivedAnyRecord = false;
      const attemptController = new AbortController();
      const forwardAbort = () => attemptController.abort();
      controller.signal.addEventListener("abort", forwardAbort, { once: true });
      let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
      try {
        // oxlint-disable-next-line effecttsgo/global-fetch -- Browser streaming ReadableStream reader outside Effect runtime.
        const response = await fetch(url, {
          method: "GET",
          credentials: options?.credentials ?? "omit",
          signal: attemptController.signal,
        });
        if (response.status === 401) {
          callbacks.onUnauthorized?.();
          return;
        }
        if (response.status === 403) {
          callbacks.onError?.(new Error("Access to this media stream is forbidden."));
          return;
        }
        if (!response.ok || !response.body) {
          throw new Error(`Media stream failed with HTTP ${response.status}.`);
        }
        reader = response.body.getReader();
        const parser = new SurfaceMediaRecordParser();
        for (;;) {
          const { done, value } = await reader.read();
          if (done || closed) break;
          if (value) {
            const batch = parser.push(value);
            if (batch.length > 0) {
              receivedAnyRecord = true;
              retryDelayMs = RECONNECT_INITIAL_MS;
            }
            for (const record of batch) {
              handleRecord(record);
            }
          }
        }
      } catch {
        // Transient network / proxy drops reconnect with capped backoff without flagging a hard failure.
      } finally {
        controller.signal.removeEventListener("abort", forwardAbort);
        const activeReader = reader;
        reader = null;
        if (activeReader !== null) {
          void activeReader.cancel().catch(() => undefined);
        }
        attemptController.abort();
      }
      if (closed || controller.signal.aborted) break;
      await sleepAbortable(retryDelayMs, controller.signal);
      retryDelayMs = receivedAnyRecord
        ? RECONNECT_INITIAL_MS
        : Math.min(RECONNECT_MAX_MS, retryDelayMs * 2);
    }
  })();

  return () => {
    closed = true;
    pendingImage = null;
    signal?.removeEventListener("abort", onAbort);
    controller.abort();
  };
}

export interface SurfaceMediaInputChannel {
  readonly send: (event: ComputerInputEvent) => void;
  readonly close: () => void;
}

export function openSurfaceMediaInputChannel(
  wsUrl: string,
  options?: { readonly onUnauthorized?: () => void },
): SurfaceMediaInputChannel {
  let socket: WebSocket | null = null;
  let closedByCaller = false;
  let retryDelayMs = RECONNECT_INITIAL_MS;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  const pendingEvents: string[] = [];
  const MAX_PENDING_INPUT_EVENTS = 32;

  const hasAuthTicket = (() => {
    try {
      const parsed = new URL(wsUrl);
      return (
        parsed.searchParams.has("wsTicket") ||
        parsed.searchParams.has("ticket") ||
        parsed.searchParams.has("token")
      );
    } catch {
      return /[?&](?:wsTicket|ticket|token)=/.test(wsUrl);
    }
  })();

  const connect = () => {
    if (closedByCaller) return;
    let opened = false;
    const next = new WebSocket(wsUrl);
    socket = next;
    next.addEventListener("open", () => {
      opened = true;
      retryDelayMs = RECONNECT_INITIAL_MS;
      while (pendingEvents.length > 0 && next.readyState === WebSocket.OPEN) {
        const queued = pendingEvents.shift();
        if (queued !== undefined) next.send(queued);
      }
    });
    next.addEventListener("close", (event) => {
      if (socket === next) {
        socket = null;
      }
      if (closedByCaller) return;
      if (
        event.code === 4401 ||
        event.code === 1008 ||
        (!opened && event.code === 1006 && hasAuthTicket)
      ) {
        options?.onUnauthorized?.();
        return;
      }
      const delay = retryDelayMs;
      retryDelayMs = Math.min(RECONNECT_MAX_MS, retryDelayMs * 2);
      // oxlint-disable-next-line effecttsgo/global-timers -- Browser WebSocket reconnect backoff outside Effect runtime.
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delay);
    });
  };

  connect();

  return {
    send: (event) => {
      const payload = JSON.stringify(event);
      if (socket !== null && socket.readyState === WebSocket.OPEN) {
        socket.send(payload);
        return;
      }
      if (!closedByCaller && pendingEvents.length < MAX_PENDING_INPUT_EVENTS) {
        pendingEvents.push(payload);
      }
    },
    close: () => {
      closedByCaller = true;
      pendingEvents.length = 0;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      const active = socket;
      socket = null;
      if (
        active !== null &&
        (active.readyState === WebSocket.OPEN || active.readyState === WebSocket.CONNECTING)
      ) {
        active.close();
      }
    },
  };
}
