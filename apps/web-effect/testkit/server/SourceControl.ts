import {
  SourceControlProviderKind,
  type SourceControlDiscoveryResult,
  type VcsStatusStreamEvent,
  WS_METHODS,
} from "@t3tools/contracts";
import { answer, subscription } from "@t3tools/client-runtime/testkit/Wire";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ServerContext } from "./Context.ts";

/** The checkout and the source control tools on the server's machine. */
export interface SourceControlOptions {
  /** What the checkout's status reports first; open with no status yet unless set. */
  readonly vcs?: VcsStatusStreamEvent;
  /** The tools the server finds; git, and GitHub signed in as `julius`, unless set. */
  readonly discovery?: SourceControlDiscoveryResult;
}

/** git installed, and the GitHub CLI signed in as `julius`. */
export const GIT_AND_GITHUB: SourceControlDiscoveryResult = {
  versionControlSystems: [
    {
      kind: "git",
      implemented: true,
      label: "Git",
      executable: "git",
      status: "available",
      version: Option.some("2.47.0"),
      installHint: "Install Git",
      detail: Option.none(),
    },
  ],
  sourceControlProviders: [
    {
      kind: SourceControlProviderKind.make("github"),
      label: "GitHub",
      executable: "gh",
      status: "available",
      version: Option.some("2.63.0"),
      installHint: "Install the GitHub CLI",
      detail: Option.none(),
      auth: {
        status: "authenticated",
        account: Option.some("julius"),
        host: Option.some("github.com"),
        detail: Option.none(),
      },
    },
  ],
};

/** The checkout's live status and refs, its review diff, and the tools the server found. */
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
  const discoveries = answer(
    ctx.host,
    WS_METHODS.serverDiscoverSourceControl,
    () => options.discovery ?? GIT_AND_GITHUB,
  );
  return { status, refLists, discoveries };
};

export type FakeSourceControl = ReturnType<typeof install>;
