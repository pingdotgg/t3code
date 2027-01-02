import { PreviewViewportSetting } from "@t3tools/contracts/preview";
import * as UiSchema from "effect/ui/UiSchema";
import * as Schema from "effect/Schema";

/** What the preview chrome asks the page to do. */
export const BrowserAction = UiSchema.TaggedEnum({
  Navigate: { url: Schema.String },
  History: { delta: Schema.Literals([-1, 1]) },
  Reload: { ignoreCache: Schema.Boolean },
  StopLoading: {},
  SetViewport: { setting: PreviewViewportSetting },
  TakeControl: {},
  ReleaseControl: {},
  AnswerDialog: {
    dialogId: Schema.optional(Schema.String),
    accept: Schema.Boolean,
    promptText: Schema.String,
  },
});
export type BrowserAction = typeof BrowserAction.Type;
