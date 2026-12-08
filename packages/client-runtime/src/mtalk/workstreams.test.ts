import { describe, it, expect } from "vite-plus/test";
import * as Schema from "effect/Schema";
import {
  ThreadTag,
  WorkstreamName,
  ExistingWorkstreamName,
  EnvironmentId,
  ThreadId,
  WorkstreamThread,
  type WorkstreamBrief,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import {
  readWorkstreamTag,
  workstreamTagChanges,
  validWorkstreamName,
  placementPrepass,
  ruleLinks,
  groupWorkstreams,
  threadStep,
  threadTone,
  prTone,
  coveredActivity,
  briefTrigger,
  shouldPlace,
  placementDue,
  unattendedPrs,
} from "./workstreams.ts";
const decodeTag = Schema.decodeSync(ThreadTag);
const decodeExistingName = Schema.decodeSync(ExistingWorkstreamName);
const decodeName = Schema.decodeSync(WorkstreamName);
const decodeThread = Schema.decodeSync(WorkstreamThread);
const now = Date.parse("2026-12-07T12:00:00Z");
const env = EnvironmentId.make("local");
function thread(id: string, patch: Partial<WorkstreamThread> = {}): WorkstreamThread {
  return decodeThread({
    environmentId: env,
    threadId: ThreadId.make(id),
    title: id,
    project: "App",
    repository: "github.com/acme/app",
    defaultBranch: "main",
    branch: "feature",
    worktreePath: "/worktrees/feature",
    tags: [],
    personal: false,
    excluded: false,
    scheduled: false,
    settledAt: null,
    updatedAt: "2026-12-07T10:00:00Z",
    snoozed: false,
    waiting: false,
    reply: false,
    working: false,
    failed: false,
    plan: false,
    pullRequests: [],
    messageCount: 2,
    latestMessageId: "m2",
    finished: true,
    ...patch,
  });
}
function pr(
  patch: Partial<NonNullable<ThreadPullRequestLink["snapshot"]>> = {},
  link: Partial<ThreadPullRequestLink> = {},
): ThreadPullRequestLink {
  return {
    host: "github.com",
    repository: "acme/app",
    number: 1,
    url: "https://github.com/acme/app/pull/1",
    source: "manual",
    linkedAt: "2026-12-07T10:00:00Z",
    snapshot: {
      state: "open",
      title: "Feature",
      headBranch: "feature",
      baseBranch: "main",
      isDraft: false,
      syncedAt: "2026-12-07T10:00:00Z",
      updatedAt: "2026-12-07T10:00:00Z",
      author: { login: "mark", name: null, avatarUrl: null },
      ...patch,
    },
    stack: null,
    ...link,
  };
}
const accounts = ["github.com/mark"];
describe("workstream tags", () => {
  it("keeps exact case, last tag wins, none persists and every write cleans stale names", () => {
    expect(readWorkstreamTag(["a", "ws:Hiring", "ws:hiring"])).toBe("hiring");
    expect(readWorkstreamTag(["ws:Hiring", "ws:-"])).toBeNull();
    expect(readWorkstreamTag(["other"])).toBeUndefined();
    expect(workstreamTagChanges(["ws:A", "other", "ws:B"], "A")).toEqual([
      { tag: "ws:A", enabled: false },
      { tag: "ws:A", enabled: true },
      { tag: "ws:B", enabled: false },
    ]);
    expect(workstreamTagChanges(["ws:A", "ws:B"], "B")).toEqual([{ tag: "ws:A", enabled: false }]);
    expect(workstreamTagChanges(["ws:A"], null)).toEqual([
      { tag: "ws:-", enabled: true },
      { tag: "ws:A", enabled: false },
    ]);
    expect(workstreamTagChanges(["ws:-"], undefined)).toEqual([{ tag: "ws:-", enabled: false }]);
    for (const value of ["", "-", "a\nb", "x".repeat(61)])
      expect(validWorkstreamName(value)).toBe(false);
    expect(validWorkstreamName("x".repeat(60))).toBe(true);
    expect(() => decodeName("x".repeat(61))).toThrow();
    expect(decodeExistingName(" Feature ")).toBe(" Feature ");
    expect(decodeTag("ws~:" + "x".repeat(60))).toHaveLength(64);
    expect(decodeName("  " + "x".repeat(60) + "  ")).toHaveLength(60);
    expect(validWorkstreamName("  -  ")).toBe(false);
    expect(workstreamTagChanges([], "  Name  ")).toEqual([{ tag: "ws:Name", enabled: true }]);
  });
});
describe("placement rules", () => {
  it("inherits launch transitively before PR and branch, without merging explicit placements or creating automatic groups", () => {
    const root = thread("root", { tags: ["ws:Launch"] });
    const child = thread("child", {
      worktreePath: null,
      launchedBy: { environmentId: env, threadId: root.threadId },
    });
    const grand = thread("grand", {
      worktreePath: null,
      launchedBy: { environmentId: env, threadId: child.threadId },
    });
    const named = thread("named", { tags: ["ws:Other"] });
    const removed = thread("removed", { tags: ["ws:-"] });
    const result = placementPrepass([grand, child, root, named, removed], accounts, now);
    expect(result.every((r) => r.reason === "launch")).toBe(true);
    expect(result.map((r) => [r.thread.threadId, r.name])).toEqual([
      ["child", "Launch"],
      ["grand", "Launch"],
    ]);
    expect(placementPrepass([thread("a"), thread("b")], accounts, now)).toEqual([]);
    expect(groupWorkstreams([thread("a"), thread("b")], accounts, now).ungrouped).toHaveLength(2);
  });
  it("joins only owned loaded PRs and limits broad PR-linking threads", () => {
    const a = thread("a", { pullRequests: [pr()], branch: null, worktreePath: null });
    const b = thread("b", { pullRequests: [pr()], branch: null, worktreePath: null });
    expect(ruleLinks(a, b, accounts)).toBe("pr");
    expect(ruleLinks(a, b, [])).toBeUndefined();
    expect(ruleLinks({ ...a, pullRequests: [pr({}, { source: "created" })] }, b, accounts)).toBe(
      "pr",
    );
    const created = {
      ...a,
      tags: ["ws:Feature"],
      pullRequests: [pr({ author: null }, { source: "created" })],
    };
    const manual = { ...b, pullRequests: [pr({ author: null })] };
    expect(
      placementPrepass([created, manual], [], now).map((p) => [
        p.thread.threadId,
        p.name,
        p.reason,
      ]),
    ).toEqual([["b", "Feature", "pr"]]);
    expect(
      ruleLinks(
        manual,
        { ...created, pullRequests: [pr({}, { source: "created", snapshot: null })] },
        [],
      ),
    ).toBeUndefined();
    const broad = { ...a, pullRequests: [pr(), pr({}, { number: 2 }), pr({}, { number: 3 })] };
    expect(ruleLinks(broad, b, accounts)).toBeUndefined();
    expect(ruleLinks({ ...broad, branch: "feature" }, b, accounts)).toBe("pr");
    expect(
      ruleLinks(
        {
          ...broad,
          pullRequests: [
            ...broad.pullRequests.slice(0, 2),
            pr({}, { number: 3, source: "stack-dismissed" }),
          ],
        },
        b,
        accounts,
      ),
    ).toBe("pr");
    expect(
      ruleLinks({ ...a, pullRequests: [pr({}, { snapshot: null })] }, b, accounts),
    ).toBeUndefined();
  });
  it("excludes main checkouts, default branches, scheduled runs and unseen launch targets", () => {
    const a = thread("a", { tags: ["ws:Feature"] }),
      b = thread("b");
    expect(ruleLinks(a, b, accounts)).toBe("branch");
    expect(ruleLinks({ ...a, defaultBranch: null }, { ...b, defaultBranch: null }, accounts)).toBe(
      "branch",
    );
    for (const branch of ["main", "master", "trunk", "develop"]) {
      expect(
        ruleLinks(
          { ...a, branch, defaultBranch: null },
          { ...b, branch, defaultBranch: null },
          accounts,
        ),
      ).toBeUndefined();
    }
    expect(ruleLinks({ ...a, branch: "main" }, { ...b, branch: "main" }, accounts)).toBeUndefined();
    expect(ruleLinks({ ...a, worktreePath: null }, b, accounts)).toBeUndefined();
    expect(placementPrepass([a, { ...b, scheduled: true }], accounts, now)).toEqual([]);
    expect(
      placementPrepass(
        [
          { ...a, excluded: true },
          { ...b, launchedBy: { environmentId: env, threadId: a.threadId } },
        ],
        accounts,
        now,
      ),
    ).toEqual([]);
    expect(
      placementPrepass(
        [
          {
            ...b,
            worktreePath: null,
            launchedBy: { environmentId: env, threadId: ThreadId.make("missing") },
          },
        ],
        accounts,
        now,
      ),
    ).toEqual([]);
    const departed = { ...a, excluded: true, movedAway: true };
    expect(
      placementPrepass(
        [departed, { ...b, launchedBy: { environmentId: env, threadId: a.threadId } }],
        accounts,
        now,
      )[0]?.name,
    ).toBe("Feature");
  });
  it("backfills only recent settled work and retries model-none after five messages", () => {
    const t = thread("a");
    expect(shouldPlace({ ...t, finished: false }, undefined, now)).toBe(false);
    expect(shouldPlace({ ...t, settledAt: "2026-11-01T00:00:00Z" }, undefined, now)).toBe(false);
    expect(shouldPlace({ ...t, settledAt: "2026-12-06T00:00:00Z" }, undefined, now)).toBe(true);
    const previous = {
      environmentId: env,
      threadId: t.threadId,
      name: null,
      model: "Luna",
      reason: "model" as const,
      messageCount: 2,
    };
    expect(shouldPlace({ ...t, messageCount: 6 }, previous, now)).toBe(false);
    expect(shouldPlace({ ...t, messageCount: 7 }, previous, now)).toBe(true);
    expect(shouldPlace({ ...t, tags: ["ws:-"], messageCount: 7 }, previous, now)).toBe(false);
    expect(placementDue(true, now, now - 120000)).toBe(true);
    expect(placementDue(false, now, now - 120000)).toBe(false);
  });
});
describe("list and lanes", () => {
  it("derives steps, colour precedence, sections and unknown-PR settlement", () => {
    const t = thread("a", { tags: ["ws:Feature"], worktreePath: null });
    expect(threadStep(t)).toBe(0);
    expect(threadStep({ ...t, stepHint: "dive" })).toBe(1);
    expect(threadStep({ ...t, plan: true })).toBe(2);
    expect(threadStep({ ...t, stepHint: "full-send" })).toBe(3);
    expect(threadStep({ ...t, stepHint: "babysit" })).toBe(4);
    expect(threadTone({ ...t, waiting: true, failed: true, working: true })).toBe("you");
    expect(threadTone({ ...t, snoozed: true, reply: true })).toBe("idle");
    expect(prTone(pr({ reviewDecision: "changes-requested" }), [{ ...t, waiting: true }])).toBe(
      "you",
    );
    expect(prTone(pr({ reviewDecision: "changes-requested" }), [t])).toBe("blocked");
    expect(prTone(pr({ reviewDecision: "approved", mergeability: "mergeable" }), [t])).toBe("you");
    expect(groupWorkstreams([t], accounts, now).workstreams[0]?.section).toBe("working");
    expect(
      groupWorkstreams([{ ...t, updatedAt: "2026-12-01T00:00:00Z" }], accounts, now).workstreams[0]
        ?.section,
    ).toBe("inactive");
    const settled = { ...t, settledAt: t.updatedAt };
    expect(groupWorkstreams([settled], accounts, now).workstreams[0]?.section).toBe("settled");
    expect(
      groupWorkstreams([{ ...settled, pullRequests: [pr()] }], accounts, now).workstreams[0]
        ?.section,
    ).toBe("inactive");
    const unknown = groupWorkstreams(
      [{ ...settled, pullRequests: [pr({}, { snapshot: null })] }],
      accounts,
      now,
    ).workstreams[0]!;
    expect(unknown.section).not.toBe("settled");
    expect(unknown.lanes).toHaveLength(0);
    expect(unknown.prs).toHaveLength(1);
  });
  it("keeps needs-you global but excludes personal, hidden, nested, scheduled and snoozed rows", () => {
    const t = thread("a", { waiting: true });
    const list = groupWorkstreams(
      [
        t,
        { ...t, threadId: ThreadId.make("personal"), personal: true },
        { ...t, excluded: true },
        { ...t, scheduled: true },
        { ...t, snoozed: true },
      ],
      accounts,
      now,
    );
    expect(list.needsYou).toEqual([t]);
    expect(
      groupWorkstreams(
        [
          { ...t, tags: ["ws:Hiring"] },
          { ...t, threadId: ThreadId.make("other"), tags: ["ws:hiring"] },
        ],
        accounts,
        now,
      ).workstreams,
    ).toHaveLength(2);
    expect(
      unattendedPrs([{ ...t, pullRequests: [pr({ checksState: "failing" })] }], accounts),
    ).toHaveLength(1);
  });
});
it("attaches scheduled automation to an owned PR without creating membership", () => {
  const parent = thread("parent", { tags: ["ws:Feature"], pullRequests: [pr()] });
  const automation = thread("automation", { scheduled: true, working: true, pullRequests: [pr()] });
  const result = groupWorkstreams([parent, automation], accounts, now);
  expect(result.workstreams[0]?.threads).toEqual([parent]);
  expect(result.workstreams[0]?.automation).toEqual([automation]);
  expect(result.workstreams[0]?.lanes[0]?.tone).toBe("idle");
  expect(result.ungrouped).toEqual([]);
});
describe("brief trigger rules", () => {
  const t = thread("a", { tags: ["ws:Feature"] });
  const activity = coveredActivity([t], []);
  const brief: WorkstreamBrief = {
    name: "Feature",
    goal: "Goal",
    where: "Here",
    nextStep: "Next",
    replies: [],
    model: "Luna",
    writtenAt: now - 3600_000,
    activity,
  };
  const base = {
    enabled: true,
    name: "Feature",
    settled: false,
    brief,
    activity,
    now,
    changedAt: now - 120000,
  };
  it("fires at a quiet turning point, five messages, three changed hours, explicit Refresh or first open", () => {
    const joined = coveredActivity([t, thread("b")], []);
    expect(briefTrigger({ ...base, activity: joined })).toBe(true);
    expect(briefTrigger({ ...base, activity: joined, changedAt: now - 119999 })).toBe(false);
    expect(
      briefTrigger({ ...base, activity: coveredActivity([{ ...t, waiting: true }], []) }),
    ).toBe(true);
    expect(
      briefTrigger({ ...base, activity: coveredActivity([t], [pr({ state: "merged" })]) }),
    ).toBe(true);
    const reviewed = {
      ...brief,
      activity: coveredActivity(
        [t],
        [pr({ reviewDecision: "review-required", checksState: "passing" })],
      ),
    };
    expect(
      briefTrigger({
        ...base,
        brief: reviewed,
        activity: coveredActivity(
          [t],
          [pr({ reviewDecision: "changes-requested", checksState: "passing" })],
        ),
      }),
    ).toBe(true);
    expect(
      briefTrigger({
        ...base,
        brief: reviewed,
        activity: coveredActivity(
          [t],
          [pr({ reviewDecision: "review-required", checksState: "failing" })],
        ),
      }),
    ).toBe(true);
    expect(
      briefTrigger({
        ...base,
        brief: reviewed,
        activity: coveredActivity(
          [t],
          [pr({ reviewDecision: "review-required", checksState: "pending" })],
        ),
      }),
    ).toBe(false);
    expect(
      briefTrigger({
        ...base,
        activity: coveredActivity([{ ...t, messageCount: 7 }], []),
        changedAt: now,
      }),
    ).toBe(true);
    expect(
      briefTrigger({
        ...base,
        brief: { ...brief, writtenAt: now - 10800_000 },
        activity: coveredActivity([{ ...t, latestMessageId: "m3" }], []),
      }),
    ).toBe(true);
    expect(briefTrigger({ ...base, refresh: true })).toBe(true);
    expect(briefTrigger({ ...base, brief: null, opened: true })).toBe(true);
  });
  it("refuses unchanged activity, the ten-minute floor, Settled, Ungrouped, off and missing brief without opening", () => {
    expect(briefTrigger(base)).toBe(false);
    const changed = coveredActivity([{ ...t, messageCount: 8 }], []);
    expect(
      briefTrigger({ ...base, activity: changed, brief: { ...brief, writtenAt: now - 599999 } }),
    ).toBe(false);
    for (const patch of [{ enabled: false }, { name: null }, { settled: true }])
      expect(briefTrigger({ ...base, ...patch, refresh: true })).toBe(false);
    expect(briefTrigger({ ...base, brief: null })).toBe(false);
    expect(briefTrigger({ ...base, brief: null, now: now + 10800_000 })).toBe(false);
    expect(
      briefTrigger({
        ...base,
        activity: changed,
        brief: { ...brief, writtenAt: now - 1 },
        refresh: true,
      }),
    ).toBe(true);
  });
});

it("owner tags always beat later organizer tags and all owner actions clear automatic tags", () => {
  expect(readWorkstreamTag(["ws:Owner", "ws~:Later"])).toBe("Owner");
  expect(readWorkstreamTag(["ws:-", "ws~:Later"])).toBeNull();
  expect(readWorkstreamTag(["ws~:First", "ws~:Last"])).toBe("Last");
  for (const target of ["Moved", "Renamed", null, undefined]) {
    let tags = ["ws~:Auto", "ws:Old", "unrelated"];
    for (const c of workstreamTagChanges(tags, target))
      tags = c.enabled ? [...tags, c.tag] : tags.filter((t) => t !== c.tag);
    expect(tags.some((t) => t.startsWith("ws~:"))).toBe(false);
    expect(readWorkstreamTag(tags)).toBe(target);
  }
  expect(workstreamTagChanges(["ws:Owner", "ws~:Old"], "New", true)).not.toContainEqual({
    tag: "ws:Owner",
    enabled: false,
  });
});
it("closed PRs ignore old failure and moving signals and duplicate links keep terminal, loaded, newest snapshots", () => {
  const t = thread("t", { tags: ["ws:Feature"], failed: true, working: true });
  for (const state of ["closed", "merged"] as const) {
    expect(
      prTone(pr({ state, checksState: "failing", reviewDecision: "changes-requested" }), [t]),
    ).toBe("idle");
    expect(
      prTone(
        pr(
          { state, checksState: "pending" },
          {
            watch: {
              startedAt: t.updatedAt,
              headSha: null,
              failedChecks: [],
              passed: false,
              passedChecks: [],
              remarksThrough: t.updatedAt,
              remarkIds: [],
              conflicting: false,
              wakes: 0,
            },
          },
        ),
        [t],
      ),
    ).toBe("idle");
  }
  const merged = pr({ state: "merged", updatedAt: "2026-12-06T00:00:00Z" });
  for (const links of [
    [merged, pr(), pr({}, { snapshot: null })],
    [pr({}, { snapshot: null }), pr(), merged],
  ]) {
    const grouped = groupWorkstreams(
      links.map((p, i) => thread(String(i), { tags: ["ws:Feature"], pullRequests: [p] })),
      accounts,
      now,
    );
    expect(grouped.workstreams[0]?.prs).toHaveLength(1);
    expect(grouped.workstreams[0]?.prs[0]?.snapshot?.state).toBe("merged");
  }
  expect(
    unattendedPrs(
      [
        thread("open", { pullRequests: [pr({ checksState: "failing" })] }),
        thread("merged", { pullRequests: [merged] }),
      ],
      accounts,
    ),
  ).toEqual([]);
  const newer = pr({ title: "New", updatedAt: "2026-12-07T11:00:00Z" });
  expect(
    groupWorkstreams(
      [
        thread("a", { tags: ["ws:F"], pullRequests: [newer] }),
        thread("b", { tags: ["ws:F"], pullRequests: [pr()] }),
      ],
      accounts,
      now,
    ).workstreams[0]?.prs[0]?.snapshot?.title,
  ).toBe("New");
});
it("groups reserved JavaScript keys safely", () => {
  expect(
    groupWorkstreams(
      [thread("a", { tags: ["ws:__proto__"] }), thread("b", { tags: ["ws:constructor"] })],
      accounts,
      now,
    )
      .workstreams.map((w) => w.name)
      .sort(),
  ).toEqual(["__proto__", "constructor"]);
});
it("reasks none once for new names, excluding offline and read-only threads", () => {
  const t = thread("a");
  const previous = {
    environmentId: env,
    threadId: t.threadId,
    name: null,
    model: "Luna",
    reason: "model" as const,
    messageCount: 2,
    nameSet: '["A"]',
  };
  expect(shouldPlace(t, previous, now, '["A","B"]')).toBe(true);
  expect(shouldPlace(t, { ...previous, nameSet: '["A","B"]' }, now, '["A","B"]')).toBe(false);
  expect(shouldPlace(t, previous, now, "[]")).toBe(false);
  expect(shouldPlace({ ...t, automaticEligible: false }, undefined, now)).toBe(false);
  for (const n of ["ungrouped", "Ungrouped", "/", ".", "..", "x?y", "x#y"])
    expect(validWorkstreamName(n)).toBe(false);
});

it("revisits launch inheritance when a parent becomes placed by PR", () => {
  const anchor = thread("anchor", { tags: ["ws:PR"], worktreePath: null, pullRequests: [pr()] });
  const parent = thread("parent", { worktreePath: null, pullRequests: [pr()] });
  const child = thread("child", { launchedBy: { environmentId: env, threadId: parent.threadId } });
  const branch = thread("branch", { tags: ["ws:Branch"] });
  const result = placementPrepass([child, parent, branch, anchor], accounts, now);
  expect(result.find((r) => r.thread.threadId === child.threadId)?.name).toBe("PR");
  expect(result.find((r) => r.thread.threadId === child.threadId)?.reason).toBe("launch");
});

it("propagates a source's upgraded name to PR-dependent placements", () => {
  const branchAnchor = thread("a", { tags: ["ws:A"] });
  const prAnchor = thread("b", { tags: ["ws:B"], worktreePath: null, pullRequests: [pr()] });
  const root = thread("root");
  const parent = thread("parent", {
    worktreePath: null,
    launchedBy: { environmentId: env, threadId: root.threadId },
    pullRequests: [pr(), pr({}, { number: 2 })],
  });
  const dependent = thread("dependent", {
    worktreePath: null,
    pullRequests: [pr({}, { number: 2 })],
  });
  const result = placementPrepass([parent, dependent, root, prAnchor, branchAnchor], accounts, now);
  expect(result.find((p) => p.thread.threadId === parent.threadId)?.name).toBe("A");
  expect(result.find((p) => p.thread.threadId === dependent.threadId)?.name).toBe("A");
  expect(result.find((p) => p.thread.threadId === dependent.threadId)?.reason).toBe("pr");
});

it("uses a reopened snapshot in either order and retains duplicate ownership evidence", () => {
  const closed = pr({ state: "closed", updatedAt: "2026-12-06T00:00:00Z" });
  const reopened = pr({
    state: "open",
    checksState: "failing",
    updatedAt: "2026-12-07T11:00:00Z",
    author: null,
  });
  for (const evidence of [pr({}, { source: "created" }), pr()]) {
    for (const links of [
      [closed, evidence, reopened],
      [reopened, evidence, closed],
    ]) {
      const threads = links.map((p, i) =>
        thread(String(i), { tags: ["ws:Feature"], pullRequests: [p] }),
      );
      const ownerAccounts = evidence.source === "created" ? [] : accounts;
      const grouped = groupWorkstreams(threads, ownerAccounts, now).workstreams[0]!;
      expect(grouped.prs).toHaveLength(1);
      expect(grouped.lanes).toHaveLength(1);
      expect(grouped.prs[0]?.snapshot?.state).toBe("open");
      expect(grouped.prs[0]?.snapshot?.checksState).toBe("failing");
      expect(grouped.prs[0]?.snapshot?.author?.login).toBe("mark");
      expect(unattendedPrs(threads, ownerAccounts)).toHaveLength(1);
      if (evidence.source === "created") expect(grouped.prs[0]?.source).toBe("created");
    }
  }
});
