import { type VcsStatusStreamEvent, WS_METHODS } from "@t3tools/contracts";
import { answer, subscription } from "@t3tools/client-runtime/testkit/Wire";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { ServerContext } from "./Context.ts";

/** The checkout on the server's machine. */
export interface SourceControlOptions {
  /** What the checkout's status reports first; open with no status yet unless set. */
  readonly vcs?: VcsStatusStreamEvent;
}

/** The checkout's live status and refs, and its review diff. */
export const install = (ctx: ServerContext, options: SourceControlOptions = {}) => {
  const status = subscription(ctx.host, WS_METHODS.subscribeVcsStatus, () =>
    options.vcs === undefined ? [] : [options.vcs],
  );
  const local = options.vcs?._tag === "snapshot" ? options.vcs.local : null;
  const refLists = answer(ctx.host, WS_METHODS.vcsListRefs, () => ({
    isRepo: local?.isRepo === true,
    hasPrimaryRemote: local?.hasPrimaryRemote === true,
    refs:
      local?.refName == null
        ? []
        : [{ name: local.refName, current: true, isDefault: true, worktreePath: null }],
    nextCursor: null,
    totalCount: local?.refName == null ? 0 : 1,
  }));
  // A clean checkout: its review preview holds nothing.
  answer(ctx.host, WS_METHODS.reviewGetDiffPreview, ({ cwd }) =>
    Effect.map(DateTime.now, (generatedAt) => ({ cwd, generatedAt, sources: [] })),
  );
  return { status, refLists };
};

export type FakeSourceControl = ReturnType<typeof install>;
