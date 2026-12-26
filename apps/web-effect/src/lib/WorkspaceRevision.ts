import * as Html from "effect/ui/html/Html";
import * as Schema from "effect/Schema";

/**
 * apps/web's WorkspaceMutationIdContext: a thread's deriveWorkspaceMutationId, which moves when
 * the agent may have changed the workspace. Readers, such as chat images, read their files again.
 */
export const WorkspaceRevision = Html.component({
  name: "WorkspaceRevision",
  props: Schema.Struct({ revision: Schema.NullOr(Schema.String) }),
  model: Schema.Null,
  message: Schema.Never,
  shares: {
    value: ({ props }) => ({ revision: props.revision }),
    schema: Schema.Struct({ revision: Schema.NullOr(Schema.String) }),
  },
}).make({
  init: () => null,
  update: ($) => $.model,
});
