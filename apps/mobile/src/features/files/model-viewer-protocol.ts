import type { ModelCameraView, Vec3 } from "@t3tools/client-runtime/model-preview/annotations";
import { ModelPreviewError } from "@t3tools/client-runtime/model-preview/error";
import type { ModelSummary } from "@t3tools/client-runtime/model-preview/load";
import type {
  ModelCapture,
  ModelCapturePin,
  ModelShading,
  ModelViewPreset,
} from "@t3tools/client-runtime/model-preview/scene";
import { ZipError } from "@t3tools/client-runtime/zip/error";
import type { ModelPreviewKind } from "@t3tools/shared/filePreview";
import * as Schema from "effect/Schema";

// Shared by the native screen and the WebView page script, so keep it free of React Native.

/** A pin the page draws over the model. */
export interface ModelViewerPin extends ModelCapturePin {
  readonly id: string;
  /** Placed on an earlier revision; drawn muted. */
  readonly stale: boolean;
}

/** Native to page, through `T3ModelViewer.command`. */
export type ModelViewerCommand =
  | {
      readonly type: "theme";
      readonly background: string;
      readonly foreground: string;
      readonly pin: string;
    }
  /** Starts a load; its bytes follow on the `model:<id>` stream. A newer load replaces it. */
  | {
      readonly type: "load";
      readonly id: number;
      readonly format: ModelPreviewKind;
      /** Workspace-relative path, so the page can ask for companions; null for attachments. */
      readonly path: string | null;
    }
  /** Base64 bytes for a stream. The page acks each one before native sends the next. */
  | { readonly type: "bytes"; readonly stream: string; readonly data: string }
  /** A stream is complete, or (`ok: false`) could not be read. */
  | { readonly type: "end"; readonly stream: string; readonly ok: boolean }
  | { readonly type: "cancel"; readonly id: number }
  | { readonly type: "shading"; readonly shading: ModelShading }
  | { readonly type: "grid"; readonly visible: boolean }
  | { readonly type: "preset"; readonly preset: ModelViewPreset | "fit" }
  | { readonly type: "view"; readonly view: ModelCameraView }
  | { readonly type: "annotate"; readonly on: boolean }
  | {
      readonly type: "pins";
      readonly pins: ReadonlyArray<ModelViewerPin>;
      readonly activeId: string | null;
    }
  | {
      readonly type: "capture";
      readonly requestId: number;
      readonly pins: ReadonlyArray<ModelCapturePin>;
    };

const Vec3Schema = Schema.Tuple([Schema.Finite, Schema.Finite, Schema.Finite]);
const ViewSchema = Schema.Struct({ position: Vec3Schema, target: Vec3Schema });
const FailureCode = Schema.Union([ModelPreviewError.fields.code, ZipError.fields.code]);

const ModelViewerEventSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literals(["ready", "crashed"]) }),
  Schema.Struct({ type: Schema.Literal("ack"), stream: Schema.String }),
  /** The page asks for a workspace companion; native answers on `stream`. */
  Schema.Struct({ type: Schema.Literal("companion"), stream: Schema.String, path: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("loaded"),
    id: Schema.Number,
    revision: Schema.String,
    summary: Schema.Struct({
      format: Schema.Literals(["glb", "gltf", "obj", "stl", "3mf"]),
      meshes: Schema.Number,
      triangles: Schema.Number,
      size: Vec3Schema,
      millimetresPerUnit: Schema.NullOr(Schema.Number),
    }),
    view: ViewSchema,
  }),
  Schema.Struct({ type: Schema.Literal("failed"), id: Schema.Number, code: FailureCode }),
  /** The camera after a gesture, a preset or a restored view. */
  Schema.Struct({ type: Schema.Literal("view"), view: ViewSchema }),
  Schema.Struct({ type: Schema.Literal("pick"), point: Vec3Schema, normal: Vec3Schema }),
  Schema.Struct({ type: Schema.Literal("pin"), id: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("captured"),
    requestId: Schema.Number,
    capture: Schema.NullOr(
      Schema.Struct({
        dataUrl: Schema.String.check(Schema.isStartingWith("data:image/png;base64,")),
        width: Schema.Number,
        height: Schema.Number,
      }),
    ),
    view: ViewSchema,
  }),
]);

/** Page to native, through `ReactNativeWebView.postMessage`. */
export type ModelViewerEvent =
  | { readonly type: "ready" | "crashed" }
  | { readonly type: "ack"; readonly stream: string }
  | { readonly type: "companion"; readonly stream: string; readonly path: string }
  | {
      readonly type: "loaded";
      readonly id: number;
      readonly revision: string;
      readonly summary: ModelSummary;
      readonly view: ModelCameraView;
    }
  | {
      readonly type: "failed";
      readonly id: number;
      readonly code: typeof FailureCode.Type;
    }
  | { readonly type: "view"; readonly view: ModelCameraView }
  | { readonly type: "pick"; readonly point: Vec3; readonly normal: Vec3 }
  | { readonly type: "pin"; readonly id: string }
  | {
      readonly type: "captured";
      readonly requestId: number;
      readonly capture: ModelCapture | null;
      readonly view: ModelCameraView;
    };

export type ModelViewerFailureCode = typeof FailureCode.Type;

const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(ModelViewerEventSchema));

/** A message from the page, or null for anything the page should never send. */
export function modelViewerEvent(data: string): ModelViewerEvent | null {
  const decoded = decodeEvent(data);
  return decoded._tag === "Some" ? decoded.value : null;
}

export const modelStream = (id: number) => `model:${id}`;

/** Raw bytes per bridge message; base64 makes each a third larger. */
export const MODEL_TRANSFER_CHUNK_BYTES = 256 * 1024;

export class ModelTransferTooLargeError extends Schema.TaggedError<ModelTransferTooLargeError>()(
  "ModelTransferTooLargeError",
  {},
) {
  override get message() {
    return "The 3D model is larger than the preview limit.";
  }
}

export const isModelTransferTooLargeError = Schema.is(ModelTransferTooLargeError);

/**
 * Bytes one or more streams may still carry. A model's companions share one, so files that each
 * fit cannot together pass the allowance; each side charges bytes as they arrive.
 */
export interface ModelByteBudget {
  remaining: number;
}

export const modelByteBudget = (limit: number): ModelByteBudget => ({ remaining: limit });

function charge(budget: ModelByteBudget, bytes: number) {
  if (bytes > budget.remaining) {
    budget.remaining = 0;
    throw new ModelTransferTooLargeError();
  }
  budget.remaining -= bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

function base64ToBytes(data: string): Uint8Array<ArrayBuffer> {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/**
 * Re-chunks a byte stream into base64 messages of a fixed size, refusing it once it passes
 * `budget`. The caller pulls one message at a time, so a slow page holds back the read.
 */
export async function* modelTransferChunks(
  reader: { read(): Promise<{ done: boolean; value?: Uint8Array | undefined }> },
  budget: ModelByteBudget,
  chunkBytes = MODEL_TRANSFER_CHUNK_BYTES,
): AsyncGenerator<string, void, undefined> {
  const pending = new Uint8Array(chunkBytes);
  let filled = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    charge(budget, value.length);
    let offset = 0;
    while (offset < value.length) {
      const taken = Math.min(chunkBytes - filled, value.length - offset);
      pending.set(value.subarray(offset, offset + taken), filled);
      filled += taken;
      offset += taken;
      if (filled === chunkBytes) {
        yield bytesToBase64(pending);
        filled = 0;
      }
    }
  }
  if (filled > 0) yield bytesToBase64(pending.subarray(0, filled));
}

/** Collects decoded chunks on the page, within the same bound native enforces. */
export function createModelByteSink(budget: ModelByteBudget) {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  return {
    push(data: string) {
      const bytes = base64ToBytes(data);
      charge(budget, bytes.length);
      size += bytes.length;
      chunks.push(bytes);
    },
    bytes(): ArrayBuffer {
      const joined = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        joined.set(chunk, offset);
        offset += chunk.length;
      }
      chunks.length = 0;
      return joined.buffer;
    },
  };
}
