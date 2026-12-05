import * as Schema from "effect/Schema";

// No GT import: a worker or WebView can send this code across `postMessage`; each client translates it.
const CODES = [
  "model-invalid",
  "model-too-large",
  "model-missing-data",
  "model-webgl-unavailable",
] as const;

export type ModelPreviewErrorCode = (typeof CODES)[number];

const ENGLISH: Record<ModelPreviewErrorCode, string> = {
  "model-invalid": "This 3D model could not be read.",
  "model-too-large": "This 3D model is too large to preview.",
  "model-missing-data": "This 3D model's geometry data is missing or outside the workspace.",
  "model-webgl-unavailable": "3D previews need WebGL, which is unavailable.",
};

/** A model the preview cannot show; `message` stays English for logs. */
export class ModelPreviewError extends Schema.TaggedError<ModelPreviewError>()(
  "ModelPreviewError",
  { code: Schema.Literals(CODES) },
) {
  override get message(): string {
    return ENGLISH[this.code];
  }
}

export const isModelPreviewError = Schema.is(ModelPreviewError);
