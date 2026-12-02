import { UiSchema } from "effect/ui";
import { ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { SurfaceKind } from "./SurfaceLauncher.ts";

/** What the thread asks of its right panel. */
export const PanelAsk = UiSchema.TaggedEnum({
  /** Open a file tab; a folder (or a trailing slash) opens the Files tab on it instead. */
  OpenFile: {
    path: Schema.String,
    line: Schema.Number,
    directory: Schema.optional(Schema.Boolean),
  },
  /** apps/web's chat diff link: the Diff tab, showing `path` in `scope`. */
  RevealDiff: { path: Schema.String, scope: Schema.String },
  OpenSideChat: { threadId: ThreadId },
  /** apps/web's details-card Changes row: the Diff tab. */
  OpenChanges: {},
  /** A surface as the "+" menu opens it, e.g. the panel opened on Linked items. */
  OpenSurface: { kind: SurfaceKind },
  /**
   * apps/web's preview.toggle: show the preview, or close the panel when it is already in front,
   * unless `show` (the app just opened the panel for it).
   */
  TogglePreview: { show: Schema.Boolean },
  /** The app's `view.reopenClosed`: reopen the last closed tab. */
  ReopenClosed: {},
});
export type PanelAsk = typeof PanelAsk.Type;

/**
 * A pending ask. The panel acts once and emits `HandledRequest` with its `seq`, so the thread
 * clears it and a remounted panel finds nothing to repeat.
 */
export const PanelRequest = Schema.Struct({ seq: Schema.Number, ask: PanelAsk });
export type PanelRequest = typeof PanelRequest.Type;
