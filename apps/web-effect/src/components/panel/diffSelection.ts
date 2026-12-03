import * as Schema from "effect/Schema";

import { storedJson } from "../../lib/storage.ts";

/**
 * A thread's Diff selection, kept across sessions as apps/web's diff panel store keeps it. An
 * empty `baseRef` compares against the server's default base; the thread's Changes totals read
 * the same base.
 */
export const storedDiffSelection = (threadKey: string) =>
  storedJson(
    `t3code.effect.diffPanel.selection.${threadKey}`,
    Schema.Struct({
      scope: Schema.String,
      baseRef: Schema.String,
      /** A turn's repository section, as apps/web keeps it on the turn's selection. */
      repository: Schema.optional(Schema.String),
      /** The repository the Git scopes read, by its tracked path; null is the thread's folder. */
      gitRepository: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  );
