import { describe, it, expect } from "vite-plus/test";
import * as Schema from "effect/Schema";
import {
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
    for (const value of ["", "-", "a\nb", "x".repeat(62)])
      expect(validWorkstreamName(value)).toBe(false);
    expect(validWorkstreamName("x".repeat(61))).toBe(true);
  });
});
describe("placement rules", () => {
  it("inherits launch transitively before PR and branch, without merging explicit placements or creating automatic groups", () => {
    const root = thread("root", { tags: ["ws:Launch"] });
    const child = thread("child", { launchedBy: { environmentId: env, threadId: root.threadId } });
    const grand = thread("grand", { launchedBy: { environmentId: env, threadId: child.threadId } });
    const named = thread("named", { tags: ["ws:Other"] });
    const removed = thread("removed", { tags: ["ws:-"] });
    const result = placementPrepass([grand, child, root, named, removed], accounts);
    expect(result.map((r) => [r.thread.threadId, r.name])).toEqual([
      ["grand", "Launch"],
      ["child", "Launch"],
    ]);
    expect(placementPrepass([thread("a"), thread("b")], accounts)).toEqual([]);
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
    expect(ruleLinks({ ...a, branch: "main" }, { ...b, branch: "main" }, accounts)).toBeUndefined();
    expect(ruleLinks({ ...a, worktreePath: null }, b, accounts)).toBeUndefined();
    expect(placementPrepass([a, { ...b, scheduled: true }], accounts)).toEqual([]);
    expect(
      placementPrepass(
        [
          { ...a, excluded: true },
          { ...b, launchedBy: { environmentId: env, threadId: a.threadId } },
        ],
        accounts,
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
      ),
    ).toEqual([]);
    const departed = { ...a, excluded: true, movedAway: true };
    expect(
      placementPrepass(
        [departed, { ...b, launchedBy: { environmentId: env, threadId: a.threadId } }],
        accounts,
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
  expect(result.workstreams[0]?.lanes[0]?.tone).toBe("moving");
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
