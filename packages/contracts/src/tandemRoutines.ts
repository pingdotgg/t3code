import * as Schema from "effect/Schema";

const annotated = <S extends Schema.Top>(schema: S, description: string) =>
  schema.annotate({ description });

const Text = (description: string) => Schema.String.annotate({ description });
const Count = (description: string) => Schema.Int.annotate({ description });

const Display = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
  description:
    "Display index from desktop_observe's `displays`, e.g. 0 for the main display. Defaults to the display under the pointer.",
});
const IdempotencyKey = Schema.String.annotate({
  description:
    "Any string unique to this intent, e.g. `save-datto-1`. A retry with the same key returns the first result instead of acting again.",
});

export const TandemRoutine = Schema.Struct({
  id: Text("Routine id, a UUID, e.g. `3f0c2a9e-5b1d-4c2a-9d8e-1a2b3c4d5e6f`."),
  name: Text("Unique lowercase slug, e.g. `datto-rmm-components`."),
  title: Text("Human title, e.g. `Open Datto RMM components`."),
  description: Schema.optional(Schema.String).annotate({
    description: "What the routine is for, e.g. `Lists the components in Datto RMM`.",
  }),
  steps: Text(
    'Newline-separated desktop_act commands, e.g. `open "Safari"\\nwait 1\\npress cmd+l`.',
  ),
  revision: Count("Version number starting at 1, raised by every update, e.g. 2."),
  createdAt: Text("ISO 8601 creation time, e.g. `2026-01-31T09:30:00.000Z`."),
  updatedAt: Text("ISO 8601 time of the last change, e.g. `2026-01-31T09:30:00.000Z`."),
});
export type TandemRoutine = typeof TandemRoutine.Type;

export const TandemListRoutinesInput = Schema.Struct({
  query: Schema.optional(Schema.String).annotate({
    description:
      "Case-insensitive text matched against name, title and description, e.g. `datto`. Omit for all.",
  }),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))).annotate({
    description: "Most routines to return, 1 to 50, e.g. 10. Default 25.",
  }),
});
export type TandemListRoutinesInput = typeof TandemListRoutinesInput.Type;

export const TandemListRoutinesResult = Schema.Struct({
  routines: annotated(Schema.Array(TandemRoutine), "Matching routines, sorted by name."),
  total: Count("How many routines match, before `limit`, e.g. 3."),
  truncated: Schema.Boolean.annotate({
    description: "True when `limit` left matches out; raise it or narrow `query`.",
  }),
});
export type TandemListRoutinesResult = typeof TandemListRoutinesResult.Type;

export const TandemRoutineAction = Schema.Literals(["create", "update", "remove"]);

export const TandemSaveRoutineInput = Schema.Struct({
  action: annotated(TandemRoutineAction, "`create` a new routine, or `update` or `remove` one."),
  name: Text(
    "For create, the new slug of lowercase letters, digits and dashes, e.g. `datto-rmm-components`. For update and remove, the routine's name or id.",
  ),
  title: Schema.optional(Schema.String).annotate({
    description: "Human title, e.g. `Open Datto RMM components`. Defaults to the name on create.",
  }),
  description: Schema.optional(Schema.String).annotate({
    description:
      "What the routine is for, e.g. `Lists the components in Datto RMM`. An empty string clears it.",
  }),
  steps: Schema.optional(Schema.String).annotate({
    description:
      'Newline-separated desktop_act commands, e.g. `open "Safari"\\nwait 1\\npress cmd+l`. Required for create.',
  }),
  expectedRevision: Schema.optional(Schema.Int).annotate({
    description:
      "For update and remove: the revision you read, e.g. 2. The change is refused if the routine moved on.",
  }),
  idempotencyKey: Schema.optional(IdempotencyKey),
});
export type TandemSaveRoutineInput = typeof TandemSaveRoutineInput.Type;

export const TandemSaveRoutineResult = Schema.Struct({
  action: annotated(TandemRoutineAction, "What happened, e.g. `create`."),
  routine: annotated(TandemRoutine, "The routine after the change, or as it was when removed."),
});
export type TandemSaveRoutineResult = typeof TandemSaveRoutineResult.Type;

export const TandemRunRoutineInput = Schema.Struct({
  name: Text("The routine's name or id, e.g. `datto-rmm-components`."),
  display: Schema.optional(Display),
  idempotencyKey: Schema.optional(IdempotencyKey),
});
export type TandemRunRoutineInput = typeof TandemRunRoutineInput.Type;

export const TandemRunRoutineResult = Schema.Struct({
  routineName: Text("Name of the routine that ran, e.g. `datto-rmm-components`."),
  revision: Count("Revision of the routine that ran, e.g. 2."),
  stepsRun: Count("How many steps finished, e.g. 4."),
  stopped: Schema.optional(Schema.String).annotate({
    description: "Why the run ended early, e.g. the user stopped Tandem. Absent when it finished.",
  }),
  tandemRules: Schema.optional(Schema.String).annotate({
    description:
      "How to work for the Tandem pill, on a pill thread's first desktop call of a turn.",
  }),
});
export type TandemRunRoutineResult = typeof TandemRunRoutineResult.Type;

export const TandemCaptureMediaInput = Schema.Struct({
  mode: Schema.optional(Schema.Literals(["screenshot", "clip"])).annotate({
    description: "`screenshot` (default) for a still image, `clip` for a short silent video.",
  }),
  display: Schema.optional(Display),
  seconds: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 15 })),
  ).annotate({ description: "Clip length, 1 to 15 seconds, e.g. 8. Default 5. Clips only." }),
  label: Schema.optional(Schema.String).annotate({
    description: "Short filename label, e.g. `datto-error`. Other characters become dashes.",
  }),
  idempotencyKey: Schema.optional(IdempotencyKey),
});
export type TandemCaptureMediaInput = typeof TandemCaptureMediaInput.Type;

export const TandemCaptureMediaResult = Schema.Struct({
  filePath: Text("Absolute path of the file on the server's Mac, ending in `.jpg` or `.mov`."),
  mimeType: annotated(
    Schema.Literals(["image/jpeg", "video/quicktime"]),
    "The file's media type, e.g. `image/jpeg`.",
  ),
  sizeBytes: Count("File size in bytes, e.g. 214000."),
  width: Schema.optional(Schema.Int).annotate({
    description: "Screenshot width in pixels, e.g. 1568.",
  }),
  height: Schema.optional(Schema.Int).annotate({
    description: "Screenshot height in pixels, e.g. 1014.",
  }),
  durationSeconds: Schema.optional(Schema.Int).annotate({
    description: "Requested clip length in seconds, e.g. 5.",
  }),
});
export type TandemCaptureMediaResult = typeof TandemCaptureMediaResult.Type;

export class TandemRoutineError extends Schema.TaggedError<TandemRoutineError>()(
  "TandemRoutineError",
  {
    reason: Schema.Literals([
      "off",
      "not-found",
      "exists",
      "conflict",
      "invalid-input",
      "step-failed",
      "storage",
      "capture-failed",
    ]),
    message: Schema.String,
    /** On a conflict, the revision to send as `expectedRevision` after reading the routine again. */
    currentRevision: Schema.optional(Schema.Int),
  },
) {}
