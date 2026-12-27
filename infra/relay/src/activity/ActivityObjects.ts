import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { AccountCopy, Watermark } from "./accountCopy.ts";
import type { PublishComparison, PublishObservation } from "./shadowPublish.ts";

export class ActivityObjectError extends Schema.TaggedError<ActivityObjectError>()(
  "ActivityObjectError",
  {
    operation: Schema.Literals(["apply-copy", "observe-publish", "advance-watermark"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Activity object failed to ${this.operation.replaceAll("-", " ")}`;
  }
}

/** The relay's side of the activity Worker, which has no access to the Connect database. */
export class ActivityObjects extends Context.Service<
  ActivityObjects,
  {
    /** Returns the generation the account's object holds afterwards. */
    readonly applyCopy: (input: {
      readonly userId: string;
      readonly copy: AccountCopy;
    }) => Effect.Effect<number, ActivityObjectError>;
    readonly observePublish: (input: {
      readonly userId: string;
      readonly observation: PublishObservation;
    }) => Effect.Effect<PublishComparison, ActivityObjectError>;
    /** Returns the watermark this one replaced, if any. */
    readonly advanceWatermark: (
      watermark: Watermark,
    ) => Effect.Effect<Watermark | null, ActivityObjectError>;
  }
>()("t3code-relay/activity/ActivityObjects") {}
