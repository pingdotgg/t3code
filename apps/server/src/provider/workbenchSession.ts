import { TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const isWorkbenchSummary = Schema.is(
  Schema.Struct({
    workspaceId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
    threadNumber: Schema.Int,
    createdBy: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          name: Schema.optional(Schema.NullOr(Schema.String)),
          email: Schema.optional(Schema.NullOr(Schema.String)),
          id: Schema.String,
        }),
      ),
    ),
  }),
);

export function workbenchSessionDisplay(metadata: Readonly<Record<string, unknown>> | undefined) {
  const summary = metadata?.concord;
  if (!isWorkbenchSummary(summary)) return {};
  const author = summary.createdBy;
  return {
    workbench: {
      workspaceId: summary.workspaceId,
      threadNumber: summary.threadNumber,
      creator: (author?.name || author?.email || author?.id)?.slice(0, 256) ?? null,
    },
  };
}
