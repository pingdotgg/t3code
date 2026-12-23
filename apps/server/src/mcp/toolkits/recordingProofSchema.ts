import { PreviewAutomationRecordingCheckpoint } from "@t3tools/contracts/previewAutomation";
import * as Schema from "effect/Schema";

export const RecordingProofOutputSchema = Schema.Struct({
  attachmentId: Schema.String,
  mimeType: Schema.String,
  surface: Schema.optional(Schema.Literals(["browser", "computer", "device"])),
  title: Schema.optional(Schema.String),
  sizeBytes: Schema.optional(Schema.Int),
  durationMs: Schema.optional(Schema.Int),
  width: Schema.optional(Schema.Int),
  height: Schema.optional(Schema.Int),
  checkpoints: Schema.Array(PreviewAutomationRecordingCheckpoint),
});
