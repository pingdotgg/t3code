import type { ModelCameraView } from "@t3tools/client-runtime/model-preview/annotations";
import type { ModelCapture, ModelCapturePin } from "@t3tools/client-runtime/model-preview/scene";

import { modelViewerInjection } from "./model-viewer-document";
import {
  modelTransferChunks,
  type ModelByteBudget,
  type ModelViewerCommand,
  type ModelViewerEvent,
} from "./model-viewer-protocol";

export const MODEL_VIEWER_REPLY_TIMEOUT_MS = 15_000;

type ByteReader = {
  read(): Promise<{ done: boolean; value?: Uint8Array | undefined }>;
  cancel(): Promise<void>;
};

/**
 * Native's side of the model viewer page: it posts commands, streams bytes one acknowledged chunk
 * at a time within the preview limit, and pairs capture requests with their replies.
 */
export class ModelViewerBridge {
  private readonly acks = new Map<string, () => void>();
  private readonly captures = new Map<number, (event: ModelViewerEvent | null) => void>();
  private nextCapture = 0;
  private inject: ((script: string) => void) | null = null;

  /** Connects the mounted page, or (null) disconnects it. */
  attach(inject: ((script: string) => void) | null) {
    this.inject = inject;
  }

  /** False when no page is mounted. */
  post(command: ModelViewerCommand): boolean {
    if (!this.inject) return false;
    this.inject(modelViewerInjection(command));
    return true;
  }

  /** Settles the waits an event answers; true when it was one of them. */
  receive(event: ModelViewerEvent): boolean {
    if (event.type === "ack") {
      this.acks.get(event.stream)?.();
      return true;
    }
    if (event.type === "captured") {
      this.captures.get(event.requestId)?.(event);
      return true;
    }
    return false;
  }

  private sendChunk(stream: string, data: string, signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
      const finish = (error?: unknown) => {
        clearTimeout(timeout);
        signal.removeEventListener("abort", abort);
        this.acks.delete(stream);
        if (error === undefined) resolve();
        else reject(error);
      };
      const abort = () => finish(signal.reason);
      const timeout = setTimeout(
        () => finish(new Error("The model viewer timed out receiving a chunk.")),
        MODEL_VIEWER_REPLY_TIMEOUT_MS,
      );
      signal.addEventListener("abort", abort, { once: true });
      this.acks.set(stream, () => finish());
      if (!this.post({ type: "bytes", stream, data })) {
        finish(new Error("The model viewer is unavailable."));
      }
    });
  }

  /**
   * Streams a reader's bytes to the page as `stream`, then ends it. Rejects once `budget` runs
   * out, on a page that stops acknowledging, or on abort; the caller ends the stream as failed.
   */
  async sendStream(
    stream: string,
    open: (signal: AbortSignal) => Promise<ByteReader>,
    budget: ModelByteBudget,
    signal: AbortSignal,
  ): Promise<void> {
    const reader = await open(signal);
    const transfer = async () => {
      for await (const data of modelTransferChunks(reader, budget)) {
        signal.throwIfAborted();
        await this.sendChunk(stream, data, signal);
      }
      this.post({ type: "end", stream, ok: true });
    };
    await transfer().finally(() => void reader.cancel().catch(() => undefined));
  }

  /** A transparent PNG of the current view with `pins` drawn on it; null when the page cannot. */
  capture(
    pins: ReadonlyArray<ModelCapturePin>,
  ): Promise<{ readonly image: ModelCapture; readonly view: ModelCameraView } | null> {
    return new Promise((resolve) => {
      const requestId = ++this.nextCapture;
      const settle = (event: ModelViewerEvent | null) => {
        clearTimeout(timeout);
        this.captures.delete(requestId);
        resolve(
          event?.type === "captured" && event.capture
            ? { image: event.capture, view: event.view }
            : null,
        );
      };
      const timeout = setTimeout(() => settle(null), MODEL_VIEWER_REPLY_TIMEOUT_MS);
      this.captures.set(requestId, settle);
      if (!this.post({ type: "capture", requestId, pins })) settle(null);
    });
  }
}
