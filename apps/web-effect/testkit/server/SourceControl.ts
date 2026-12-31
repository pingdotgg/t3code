import {
  SourceControlProviderKind,
  type SourceControlProviderDiscoveryItem,
} from "@t3tools/contracts/sourceControl";
import { type VcsStatusStreamEvent } from "@t3tools/contracts/git";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Option from "effect/Option";
import { answer, subscription } from "@t3tools/client-runtime/testkit/Wire";

import type { ServerContext } from "./Context.ts";

/** The checkout on the server's machine. */
export interface SourceControlOptions {
  /** What the checkout's status reports first; open with no status yet unless set. */
  readonly vcs?: VcsStatusStreamEvent;
  /** Forges the server reports after the signed-in GitHub CLI; none unless set. */
  readonly providers?: ReadonlyArray<SourceControlProviderDiscoveryItem>;
  /** The GitHub CLI's logins beyond octocat's; none listed unless set. */
  readonly githubAccounts?: NonNullable<SourceControlProviderDiscoveryItem["auth"]["accounts"]>;
}

/** The checkout's live status and refs, and its worktrees removed. */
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
  // Git and the GitHub CLI are installed, signed in as octocat on github.com.
  answer(ctx.host, WS_METHODS.serverDiscoverSourceControl, () => ({
    versionControlSystems: [
      {
        kind: "git",
        label: "Git",
        implemented: true,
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
        version: Option.some("2.60.0"),
        installHint: "Install the GitHub CLI",
        detail: Option.none(),
        auth: {
          status: "authenticated",
          account: Option.some("octocat"),
          host: Option.some("github.com"),
          detail: Option.none(),
          ...(options.githubAccounts === undefined ? {} : { accounts: options.githubAccounts }),
        },
      },
      ...(options.providers ?? []),
    ],
  }));
  // The signed-in account's stars, by repository, none at the start.
  const starred = new Set<string>();
  answer(ctx.host, WS_METHODS.sourceControlStarred, ({ repository }) => starred.has(repository));
  const stars = answer(ctx.host, WS_METHODS.sourceControlStar, ({ repository }) => {
    starred.add(repository);
    return true;
  });
  const worktreeRemovals = answer(ctx.host, WS_METHODS.vcsRemoveWorktree, () => undefined);
  // A worktree held ahead for the next new thread, which the server creates when it is sent.
  const worktreesAhead = answer(ctx.host, WS_METHODS.vcsCreateWorktree, ({ cwd, refName }) => ({
    worktree: { path: `${cwd}-ahead`, refName },
  }));
  const refreshes = answer(ctx.host, WS_METHODS.vcsRefreshStatus, () => ({
    omitted: true as const,
  }));
  // A repository published from a folder is made on the host and pushed.
  const publishes = answer(ctx.host, WS_METHODS.sourceControlPublishRepository, (input) => ({
    repository: {
      provider: input.provider,
      nameWithOwner: input.repository,
      url: `https://github.com/${input.repository}`,
      sshUrl: `git@github.com:${input.repository}.git`,
    },
    remoteName: "origin",
    remoteUrl: `https://github.com/${input.repository}.git`,
    branch: "main",
    status: "pushed" as const,
  }));
  return { status, refLists, stars, worktreeRemovals, worktreesAhead, refreshes, publishes };
};

export type FakeSourceControl = ReturnType<typeof install>;
