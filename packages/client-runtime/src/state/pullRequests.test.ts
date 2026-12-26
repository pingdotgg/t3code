import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "@effect/vitest";

import {
  advanceScopedPullRequestRefreshState,
  appendPullRequestRefreshLog,
  EMPTY_PULL_REQUEST_REFRESH_LOG,
  observePullRequestMergeByChecks,
  observePullRequestStatus,
  pullRequestRefreshMatchesList,
  pullRequestRefreshMatchesListStats,
  pullRequestRefreshMatchesRef,
  pullRequestRefreshMatchesStack,
  reconcileThreadPullRequestSnapshots,
  withThreadPullRequestsMergedByChecks,
} from "./pullRequests.ts";

it("filters scoped pull request refresh events, handles reconnect gaps, and survives ring wraparound", () => {
  const p1 = ProjectId.make("project-1");
  const p2 = ProjectId.make("project-2");
  const pr1 = { projectId: p1, host: "github.com", repository: "acme/web", number: 1 };
  const pr1WithoutHost = { projectId: p1, repository: "acme/web", number: 1 };
  const pr2 = { projectId: p1, host: "github.com", repository: "acme/web", number: 2 };
  const otherProjectPr = { projectId: p2, host: "github.com", repository: "acme/api", number: 1 };

  const p2Turn = { revision: 1, scope: { projectId: p2 }, reason: "turn" as const };
  const p2TurnPushed = { revision: 1, scope: { projectId: p2 }, reason: "turn-pushed" as const };
  // Known serving project p1 excludes unrelated p2 turns; hostless refs never fall back across projects.
  expect(pullRequestRefreshMatchesRef(p2Turn, pr1, p1)).toBe(false);
  expect(pullRequestRefreshMatchesRef(p2Turn, pr1WithoutHost)).toBe(false);
  // Hosted refs without a known serving project conservatively match project-scoped turns without host info.
  expect(pullRequestRefreshMatchesRef(p2Turn, pr1)).toBe(true);
  expect(pullRequestRefreshMatchesRef(p2Turn, otherProjectPr)).toBe(true);
  // Plain non-push turns skip PR lists; pushed turns refresh only matching lists.
  expect(pullRequestRefreshMatchesList(p2Turn, { projectId: p1 })).toBe(false);
  expect(pullRequestRefreshMatchesList(p2Turn, { projectId: p2 })).toBe(false);
  expect(pullRequestRefreshMatchesList(p2Turn, {})).toBe(false);
  expect(pullRequestRefreshMatchesList(p2TurnPushed, { projectId: p1 })).toBe(false);
  expect(pullRequestRefreshMatchesList(p2TurnPushed, { projectId: p2 })).toBe(true);
  expect(pullRequestRefreshMatchesList(p2TurnPushed, {})).toBe(true);
  expect(pullRequestRefreshMatchesListStats(p2Turn, { refs: [pr1] })).toBe(false);
  expect(pullRequestRefreshMatchesListStats(p2Turn, { refs: [pr1, otherProjectPr] })).toBe(true);

  const pr1Mutation = {
    revision: 2,
    scope: {
      projectId: p1,
      projectIds: [p1],
      repositories: [{ host: "github.com", repository: "acme/web" }],
      reference: pr1,
    },
    reason: "mutation" as const,
  };
  expect(pullRequestRefreshMatchesRef(pr1Mutation, pr1WithoutHost)).toBe(true);
  expect(pullRequestRefreshMatchesRef(pr1Mutation, pr2)).toBe(false);
  expect(pullRequestRefreshMatchesStack(pr1Mutation, pr2)).toBe(true);
  expect(pullRequestRefreshMatchesStack(pr1Mutation, otherProjectPr)).toBe(false);
  expect(pullRequestRefreshMatchesList(pr1Mutation, { projectId: p1 })).toBe(true);
  expect(pullRequestRefreshMatchesList(pr1Mutation, { projectId: p2 })).toBe(false);

  // Two checkouts (p1, p2) sharing github.com/acme/web: both lists refresh on mutation and pushed turn,
  // while an unrelated third project p3 is excluded.
  const p3 = ProjectId.make("project-3");
  const sharedCheckoutMutation = {
    revision: 2,
    scope: {
      projectId: p1,
      projectIds: [p1, p2],
      repositories: [{ host: "github.com", repository: "acme/web" }],
      reference: pr1,
    },
    reason: "mutation" as const,
  };
  expect(pullRequestRefreshMatchesList(sharedCheckoutMutation, { projectId: p2 })).toBe(true);
  expect(pullRequestRefreshMatchesList(sharedCheckoutMutation, { projectIds: [p2, p3] })).toBe(
    true,
  );
  expect(pullRequestRefreshMatchesList(sharedCheckoutMutation, { projectId: p3 })).toBe(false);
  expect(
    pullRequestRefreshMatchesList(sharedCheckoutMutation, { projectId: p2, host: "gitlab.com" }),
  ).toBe(false);

  // Reference-scoped event without repository membership (no projectIds) conservatively refreshes
  // another project's list on the same host so a second checkout cannot go stale.
  const minimalRefMutation = {
    revision: 2,
    scope: { projectId: p1, reference: pr1 },
    reason: "mutation" as const,
  };
  expect(pullRequestRefreshMatchesList(minimalRefMutation, { projectId: p2 })).toBe(true);
  expect(
    pullRequestRefreshMatchesList(minimalRefMutation, { projectId: p2, host: "gitlab.com" }),
  ).toBe(false);

  // Cross-project reference (projectId: p1 naming repo served by p2) matches p2's turn refresh both
  // via scope.repositories and via resolved serving project identity.
  const crossProjectRef = {
    projectId: p1,
    host: "github.com",
    repository: "acme/api",
    number: 7,
  };
  const p2RepoTurn = {
    revision: 3,
    scope: {
      projectId: p2,
      projectIds: [p2],
      repositories: [{ host: "github.com", repository: "acme/api" }],
    },
    reason: "turn" as const,
  };
  expect(pullRequestRefreshMatchesRef(p2RepoTurn, crossProjectRef)).toBe(true);
  expect(pullRequestRefreshMatchesRef(p2RepoTurn, pr1, p1)).toBe(false);
  expect(pullRequestRefreshMatchesRef(p2Turn, crossProjectRef, p2)).toBe(true);
  expect(pullRequestRefreshMatchesRef(p2Turn, pr1, p1)).toBe(false);

  // Ref and stack readers without a known serving project conservatively match same-host project events,
  // exclude other hosts and hostless refs, and narrow once the serving project is known.
  const externalStackRef = {
    projectId: p1,
    host: "github.com",
    repository: "external/oss",
    number: 9,
  };
  const gitlabP3Turn = {
    revision: 4,
    scope: {
      projectId: p3,
      projectIds: [p3],
      repositories: [{ host: "gitlab.com", repository: "acme/ops" }],
    },
    reason: "turn" as const,
  };
  expect(pullRequestRefreshMatchesRef(p2RepoTurn, externalStackRef)).toBe(true);
  expect(pullRequestRefreshMatchesRef(gitlabP3Turn, externalStackRef)).toBe(false);
  expect(pullRequestRefreshMatchesRef(p2RepoTurn, externalStackRef, p1)).toBe(false);
  expect(pullRequestRefreshMatchesRef(p2RepoTurn, externalStackRef, p2)).toBe(true);
  expect(pullRequestRefreshMatchesRef(p2RepoTurn, pr1WithoutHost)).toBe(false);
  expect(pullRequestRefreshMatchesStack(p2RepoTurn, externalStackRef)).toBe(true);
  expect(pullRequestRefreshMatchesStack(gitlabP3Turn, externalStackRef)).toBe(false);
  expect(pullRequestRefreshMatchesStack(p2RepoTurn, externalStackRef, p1)).toBe(false);
  expect(pullRequestRefreshMatchesStack(p2RepoTurn, externalStackRef, p2)).toBe(true);
  expect(pullRequestRefreshMatchesStack(p2RepoTurn, pr1WithoutHost)).toBe(false);

  // Mounted query ignores >64 unrelated events; quiet reconnect replays do not bump revision.
  let log = EMPTY_PULL_REQUEST_REFRESH_LOG;
  let mountedState = advanceScopedPullRequestRefreshState(undefined, log, (event) =>
    pullRequestRefreshMatchesRef(event, pr1, p1),
  );
  for (let revision = 1; revision <= 70; revision += 1) {
    log = appendPullRequestRefreshLog(log, {
      revision,
      scope: { projectId: p2 },
      reason: "turn",
    });
    mountedState = advanceScopedPullRequestRefreshState(mountedState, log, (event) =>
      pullRequestRefreshMatchesRef(event, pr1, p1),
    );
  }
  expect(mountedState.matchingRevision).toBe(0);
  expect(log.evictedRevision).toBeGreaterThan(0);

  const replayed = appendPullRequestRefreshLog(log, {
    revision: 70,
    scope: { projectId: p2 },
    reason: "turn",
  });
  expect(replayed).toBe(log);

  // Idle query whose scannedRevision fell behind evictedRevision safely catches up.
  const idleState = advanceScopedPullRequestRefreshState(
    { scannedRevision: 1, matchingRevision: 0 },
    log,
    (event) => pullRequestRefreshMatchesRef(event, pr1, p1),
  );
  expect(idleState.matchingRevision).toBe(70);

  // Revision gap across a disconnect strips scope to unscoped so missed updates refresh all queries.
  const gapped = appendPullRequestRefreshLog(log, {
    revision: 75,
    scope: { projectId: p2 },
    reason: "turn",
  });
  const afterGap = advanceScopedPullRequestRefreshState(mountedState, gapped, (event) =>
    pullRequestRefreshMatchesRef(event, pr1, p1),
  );
  expect(afterGap.matchingRevision).toBe(75);

  // Server restart resets sequence to 1 (unscoped once), dedupes quiet reconnect replays of 1,
  // and resumes scoped filtering on consecutive revision 2 without refetching unrelated PRs.
  const restarted = appendPullRequestRefreshLog(gapped, {
    revision: 1,
    scope: { projectId: p2 },
    reason: "turn",
  });
  expect(restarted.latestRevision).toBe(76);
  const afterRestart = advanceScopedPullRequestRefreshState(afterGap, restarted, (event) =>
    pullRequestRefreshMatchesRef(event, pr1, p1),
  );
  expect(afterRestart.matchingRevision).toBe(76);

  const replayedAfterRestart = appendPullRequestRefreshLog(restarted, {
    revision: 1,
    scope: { projectId: p2 },
    reason: "turn",
  });
  expect(replayedAfterRestart).toBe(restarted);

  const nextAfterRestart = appendPullRequestRefreshLog(restarted, {
    revision: 2,
    scope: { projectId: p2 },
    reason: "turn",
  });
  expect(nextAfterRestart.latestRevision).toBe(77);
  const afterNext = advanceScopedPullRequestRefreshState(afterRestart, nextAfterRestart, (event) =>
    pullRequestRefreshMatchesRef(event, pr1, p1),
  );
  expect(afterNext.matchingRevision).toBe(76);

  // Revision gap followed by an unscoped plain turn clears `reason` as well as `scope` so mounted
  // lists catch missed mutations, while a consecutive unscoped plain turn still skips lists.
  let listLog = appendPullRequestRefreshLog(EMPTY_PULL_REQUEST_REFRESH_LOG, {
    revision: 1,
    scope: { projectId: p1 },
    reason: "turn",
  });
  let listState = advanceScopedPullRequestRefreshState(undefined, listLog, (event) =>
    pullRequestRefreshMatchesList(event, { projectId: p1 }),
  );
  expect(listState.matchingRevision).toBe(0);

  listLog = appendPullRequestRefreshLog(listLog, {
    revision: 3,
    reason: "turn",
  });
  listState = advanceScopedPullRequestRefreshState(listState, listLog, (event) =>
    pullRequestRefreshMatchesList(event, { projectId: p1 }),
  );
  expect(listState.matchingRevision).toBe(3);

  listLog = appendPullRequestRefreshLog(listLog, {
    revision: 4,
    reason: "turn",
  });
  listState = advanceScopedPullRequestRefreshState(listState, listLog, (event) =>
    pullRequestRefreshMatchesList(event, { projectId: p1 }),
  );
  expect(listState.matchingRevision).toBe(3);

  // Server restart changes `streamId`: even if the replayed revision looks consecutive (`1 -> 2`
  // plain turn after a missed mutation at new rev 1), treat it as unscoped once, preserve quiet
  // reconnect deduplication within the same `streamId`, and resume scoped filtering on rev 3.
  let genLog = appendPullRequestRefreshLog(EMPTY_PULL_REQUEST_REFRESH_LOG, {
    revision: 1,
    streamId: "stream-a",
    scope: { projectId: p1 },
    reason: "turn",
  });
  expect(
    appendPullRequestRefreshLog(genLog, {
      revision: 1,
      streamId: "stream-a",
      scope: { projectId: p1 },
      reason: "turn",
    }),
  ).toBe(genLog);
  let genListState = advanceScopedPullRequestRefreshState(undefined, genLog, (event) =>
    pullRequestRefreshMatchesList(event, { projectId: p1 }),
  );
  expect(genListState.matchingRevision).toBe(0);

  genLog = appendPullRequestRefreshLog(genLog, {
    revision: 2,
    streamId: "stream-b",
    scope: { projectId: p2 },
    reason: "turn",
  });
  expect(genLog.latestRevision).toBe(2);
  genListState = advanceScopedPullRequestRefreshState(genListState, genLog, (event) =>
    pullRequestRefreshMatchesList(event, { projectId: p1 }),
  );
  expect(genListState.matchingRevision).toBe(2);

  // Quiet reconnect to the restarted stream replays rev 2 with the same streamId -> deduped.
  expect(
    appendPullRequestRefreshLog(genLog, {
      revision: 2,
      streamId: "stream-b",
      scope: { projectId: p2 },
      reason: "turn",
    }),
  ).toBe(genLog);

  // Next consecutive event on `stream-b` resumes scoped filtering (plain turn skips P1 list).
  genLog = appendPullRequestRefreshLog(genLog, {
    revision: 3,
    streamId: "stream-b",
    scope: { projectId: p2 },
    reason: "turn",
  });
  genListState = advanceScopedPullRequestRefreshState(genListState, genLog, (event) =>
    pullRequestRefreshMatchesList(event, { projectId: p1 }),
  );
  expect(genListState.matchingRevision).toBe(2);

  // Another restart that happens to land on the exact same revision/scope/reason is NOT deduped.
  genLog = appendPullRequestRefreshLog(genLog, {
    revision: 3,
    streamId: "stream-c",
    scope: { projectId: p2 },
    reason: "turn",
  });
  expect(genLog.latestRevision).toBe(4);
  genListState = advanceScopedPullRequestRefreshState(genListState, genLog, (event) =>
    pullRequestRefreshMatchesList(event, { projectId: p1 }),
  );
  expect(genListState.matchingRevision).toBe(4);

  // First observed signal past revision 1 may have missed earlier scopes: treat it as unscoped
  // once for already-mounted queries, dedupe quiet reconnect replays, and resume scoped filtering.
  let initialGapLog = EMPTY_PULL_REQUEST_REFRESH_LOG;
  let initialGapRefState = advanceScopedPullRequestRefreshState(undefined, initialGapLog, (event) =>
    pullRequestRefreshMatchesRef(event, pr1, p1),
  );
  let initialGapListState = advanceScopedPullRequestRefreshState(
    undefined,
    initialGapLog,
    (event) => pullRequestRefreshMatchesList(event, { projectId: p1 }),
  );
  initialGapLog = appendPullRequestRefreshLog(initialGapLog, {
    revision: 2,
    streamId: "stream-d",
    scope: { projectId: p2 },
    reason: "turn",
  });
  expect(initialGapLog.latestRevision).toBe(2);
  initialGapRefState = advanceScopedPullRequestRefreshState(
    initialGapRefState,
    initialGapLog,
    (event) => pullRequestRefreshMatchesRef(event, pr1, p1),
  );
  initialGapListState = advanceScopedPullRequestRefreshState(
    initialGapListState,
    initialGapLog,
    (event) => pullRequestRefreshMatchesList(event, { projectId: p1 }),
  );
  expect(initialGapRefState.matchingRevision).toBe(2);
  expect(initialGapListState.matchingRevision).toBe(2);
  expect(
    appendPullRequestRefreshLog(initialGapLog, {
      revision: 2,
      streamId: "stream-d",
      scope: { projectId: p2 },
      reason: "turn",
    }),
  ).toBe(initialGapLog);

  initialGapLog = appendPullRequestRefreshLog(initialGapLog, {
    revision: 3,
    streamId: "stream-d",
    scope: { projectId: p2 },
    reason: "turn",
  });
  initialGapRefState = advanceScopedPullRequestRefreshState(
    initialGapRefState,
    initialGapLog,
    (event) => pullRequestRefreshMatchesRef(event, pr1, p1),
  );
  initialGapListState = advanceScopedPullRequestRefreshState(
    initialGapListState,
    initialGapLog,
    (event) => pullRequestRefreshMatchesList(event, { projectId: p1 }),
  );
  expect(initialGapRefState.matchingRevision).toBe(2);
  expect(initialGapListState.matchingRevision).toBe(2);
});

it("matches Azure DevOps URL, legacy, shorthand, and selector panels against canonical mutation notifications", () => {
  const orgA = ProjectId.make("org-a");
  const orgB = ProjectId.make("org-b");
  const orgBLegacy = ProjectId.make("org-b-legacy");

  const azureMutation = {
    revision: 2,
    scope: {
      projectId: orgB,
      projectIds: [orgB, orgBLegacy],
      repositories: [
        { host: "dev.azure.com", repository: "org-b/project/_git/web" },
        { host: "dev.azure.com", repository: "web" },
        { host: "org-b.visualstudio.com", repository: "web" },
      ],
      reference: {
        projectId: orgB,
        host: "dev.azure.com",
        repository: "org-b/project/_git/web",
        number: 7,
      },
    },
    reason: "mutation" as const,
  };

  // URL-based panels (same project, cross-project, legacy visualstudio.com) and selector panels all refresh.
  expect(
    pullRequestRefreshMatchesRef(azureMutation, {
      projectId: orgB,
      host: "dev.azure.com",
      repository: "org-b/project/_git/web",
      number: 7,
    }),
  ).toBe(true);
  expect(
    pullRequestRefreshMatchesRef(azureMutation, {
      projectId: orgA,
      host: "dev.azure.com",
      repository: "org-b/project/_git/web",
      number: 7,
    }),
  ).toBe(true);
  expect(
    pullRequestRefreshMatchesRef(azureMutation, {
      projectId: orgA,
      host: "org-b.visualstudio.com",
      repository: "project/_git/web",
      number: 7,
    }),
  ).toBe(true);
  expect(
    pullRequestRefreshMatchesRef(azureMutation, {
      projectId: orgA,
      host: "org-b.visualstudio.com",
      repository: "DefaultCollection/project/_git/web",
      number: 7,
    }),
  ).toBe(true);
  expect(
    pullRequestRefreshMatchesRef(azureMutation, {
      projectId: orgB,
      host: "dev.azure.com",
      repository: "web",
      number: 7,
    }),
  ).toBe(true);
  expect(
    pullRequestRefreshMatchesRef(azureMutation, {
      projectId: orgB,
      repository: "web",
      number: 7,
    }),
  ).toBe(true);
  expect(
    pullRequestRefreshMatchesRef(azureMutation, {
      projectId: orgBLegacy,
      host: "org-b.visualstudio.com",
      repository: "web",
      number: 7,
    }),
  ).toBe(true);

  // Other PR numbers and other Azure organizations stay excluded.
  expect(
    pullRequestRefreshMatchesRef(azureMutation, {
      projectId: orgB,
      host: "dev.azure.com",
      repository: "org-b/project/_git/web",
      number: 8,
    }),
  ).toBe(false);
  expect(
    pullRequestRefreshMatchesRef(azureMutation, {
      projectId: orgA,
      host: "dev.azure.com",
      repository: "org-a/project/_git/web",
      number: 7,
    }),
  ).toBe(false);

  // Stack and list views follow the same canonical Azure identity.
  expect(
    pullRequestRefreshMatchesStack(azureMutation, {
      projectId: orgA,
      host: "org-b.visualstudio.com",
      repository: "project/_git/web",
      number: 8,
    }),
  ).toBe(true);
  expect(
    pullRequestRefreshMatchesStack(azureMutation, {
      projectId: orgA,
      host: "dev.azure.com",
      repository: "org-a/project/_git/web",
      number: 8,
    }),
  ).toBe(false);
  expect(pullRequestRefreshMatchesList(azureMutation, { projectId: orgB })).toBe(true);
  expect(
    pullRequestRefreshMatchesList(azureMutation, {
      projectId: orgBLegacy,
      host: "org-b.visualstudio.com",
    }),
  ).toBe(true);
  expect(pullRequestRefreshMatchesList(azureMutation, { projectId: orgA })).toBe(false);

  // Shorthand dev.azure.com URL (`org/_git/web` when project equals repo) matches canonical `org/web/_git/web`.
  const shorthandMutation = {
    revision: 3,
    scope: {
      projectId: orgB,
      projectIds: [orgB],
      repositories: [
        { host: "dev.azure.com", repository: "org-b/web/_git/web" },
        { host: "dev.azure.com", repository: "web" },
      ],
      reference: {
        projectId: orgB,
        host: "dev.azure.com",
        repository: "org-b/web/_git/web",
        number: 11,
      },
    },
    reason: "checks-rerun" as const,
  };
  expect(
    pullRequestRefreshMatchesRef(shorthandMutation, {
      projectId: orgA,
      host: "dev.azure.com",
      repository: "org-b/_git/web",
      number: 11,
    }),
  ).toBe(true);

  // Cold/stale workspace index (no projectIds): deterministic org-b.visualstudio.com/web alias
  // refreshes legacy selector panels while keeping otherorg.visualstudio.com isolated.
  const otherOrgLegacy = ProjectId.make("other-org-legacy");
  const coldAzureMutation = {
    revision: 4,
    scope: {
      projectId: orgB,
      repositories: [
        { host: "dev.azure.com", repository: "org-b/project/_git/web" },
        { host: "dev.azure.com", repository: "web" },
        { host: "org-b.visualstudio.com", repository: "web" },
      ],
      reference: {
        projectId: orgB,
        host: "dev.azure.com",
        repository: "org-b/project/_git/web",
        number: 7,
      },
    },
    reason: "mutation" as const,
  };
  const orgBLegacyRef = {
    projectId: orgBLegacy,
    host: "org-b.visualstudio.com",
    repository: "web",
    number: 7,
  };
  const otherOrgLegacyRef = {
    projectId: otherOrgLegacy,
    host: "otherorg.visualstudio.com",
    repository: "web",
    number: 7,
  };
  expect(pullRequestRefreshMatchesRef(coldAzureMutation, orgBLegacyRef)).toBe(true);
  expect(pullRequestRefreshMatchesRef(coldAzureMutation, otherOrgLegacyRef)).toBe(false);
  expect(
    pullRequestRefreshMatchesRef(coldAzureMutation, {
      ...orgBLegacyRef,
      number: 8,
    }),
  ).toBe(false);
  expect(
    pullRequestRefreshMatchesStack(coldAzureMutation, {
      ...orgBLegacyRef,
      number: 8,
    }),
  ).toBe(true);
  expect(
    pullRequestRefreshMatchesStack(coldAzureMutation, {
      ...otherOrgLegacyRef,
      number: 8,
    }),
  ).toBe(false);
  expect(
    pullRequestRefreshMatchesList(coldAzureMutation, {
      projectId: orgBLegacy,
      host: "org-b.visualstudio.com",
    }),
  ).toBe(true);
  expect(
    pullRequestRefreshMatchesList(coldAzureMutation, {
      projectId: otherOrgLegacy,
      host: "otherorg.visualstudio.com",
    }),
  ).toBe(false);
  expect(pullRequestRefreshMatchesListStats(coldAzureMutation, { refs: [orgBLegacyRef] })).toBe(
    true,
  );
  expect(pullRequestRefreshMatchesListStats(coldAzureMutation, { refs: [otherOrgLegacyRef] })).toBe(
    false,
  );
});

it("shows a merge checks found first on a linked row without taking back a newer title", () => {
  const loaded = {
    state: "open",
    isDraft: false,
    title: "Loaded title",
    updatedAt: "2026-12-01T10:00:00.000Z",
  } as const;
  const link = {
    host: "github.com",
    repository: "acme/widget",
    number: 7,
    url: "https://github.com/acme/widget/pull/7",
    source: "agent",
    linkedAt: "2026-12-01T09:00:00.000Z",
    snapshot: {
      state: "open",
      title: "Renamed",
      headBranch: "improve-widget",
      baseBranch: "main",
      isDraft: false,
      updatedAt: "2026-12-01T10:01:00.000Z",
      syncedAt: "2026-12-01T10:01:00.000Z",
    },
    stack: null,
  } as const;
  const links = [link];
  const held = observePullRequestStatus(undefined, loaded);
  expect(reconcileThreadPullRequestSnapshots(links, () => held)).toBe(links);

  const merged = observePullRequestMergeByChecks(held, loaded);
  expect(reconcileThreadPullRequestSnapshots(links, () => merged)[0]?.snapshot).toMatchObject({
    state: "merged",
    title: "Renamed",
    updatedAt: "2026-12-01T10:01:00.000Z",
  });
  // A row that follows only the merge shows it over its own link, and keeps other rows' arrays.
  expect(withThreadPullRequestsMergedByChecks(links, () => false)).toBe(links);
  expect(withThreadPullRequestsMergedByChecks(links, () => true)[0]?.snapshot).toMatchObject({
    state: "merged",
    title: "Renamed",
  });
  // A repeated checks answer changes nothing, so nothing is published again.
  expect(observePullRequestMergeByChecks(merged, loaded)).toBe(merged);

  // A stale detail answer read before the merge keeps it; the read that shows it settles it.
  const reread = observePullRequestStatus(merged, { ...loaded, observedAt: 5 });
  expect(reread.mergedByChecks).toBe(true);
  const settled = observePullRequestStatus(reread, {
    ...loaded,
    state: "merged",
    updatedAt: "2026-12-01T10:02:00.000Z",
  });
  expect(settled).toEqual({ ...loaded, state: "merged", updatedAt: "2026-12-01T10:02:00.000Z" });
});

it("keeps a newer detail title when checks see the merge before the saved link syncs", () => {
  const link = {
    host: "github.com",
    repository: "acme/widget",
    number: 8,
    url: "https://github.com/acme/widget/pull/8",
    source: "agent",
    linkedAt: "2026-12-01T09:00:00.000Z",
    snapshot: {
      state: "open",
      title: "Saved title",
      headBranch: "improve-widget",
      baseBranch: "main",
      isDraft: false,
      updatedAt: "2026-12-01T10:00:00.000Z",
      syncedAt: "2026-12-01T10:00:00.000Z",
    },
    stack: null,
  } as const;
  const renamed = {
    state: "open",
    isDraft: false,
    title: "Renamed",
    updatedAt: "2026-12-01T10:01:00.000Z",
  } as const;
  const held = observePullRequestMergeByChecks(
    observePullRequestStatus(undefined, renamed),
    renamed,
  );
  // The merge goes on last: laid over the saved link first, merged would outrank the rename.
  const shown = withThreadPullRequestsMergedByChecks(
    reconcileThreadPullRequestSnapshots([link], () => held),
    () => true,
  );
  expect(shown[0]?.snapshot).toMatchObject({ state: "merged", title: "Renamed" });
});
