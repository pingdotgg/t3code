import { ProjectId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type InboxEntry, type InboxListResult } from "@t3tools/contracts/inbox";
import { describe, expect, it } from "vite-plus/test";
import {
  groupInboxItems,
  inboxItems,
  mentionedTeamTargets,
  type InboxSettings,
  rememberInboxPings,
  updateInboxHistory,
  undoInboxDone,
} from "./inbox";

const settings: InboxSettings = {
  ownIssues: false,
  ownPullRequests: false,
  backgroundSync: false,
  groups: [
    { id: "reviews", name: "Reviews", notify: true, count: true },
    { id: "other", name: "Other", notify: false, count: false },
  ],
  fallbackGroupId: "other",
  rules: [
    { id: "draft", groupId: "other", conditions: [] },
    {
      id: "requests",
      groupId: "reviews",
      conditions: [
        { kind: "org", values: ["example"] },
        { kind: "newPing", values: ["mention", "reviewRequest"] },
      ],
    },
    { id: "repository", groupId: "other", conditions: [{ kind: "repo", values: ["Example/app"] }] },
  ],
};
const entry: InboxEntry = {
  type: "pullRequest",
  repository: "Example/app",
  number: 7,
  threadId: "81",
  reason: "review_requested",
  title: "Improve search",
  author: "alex",
  updatedAt: "2026-01-01T00:00:00Z",
  url: "https://github.com/Example/app/pull/7",
};
const newer = "2026-01-02T00:00:00Z";

function page(
  entries: readonly InboxEntry[],
  accountId = "10",
  env = "local",
): readonly [EnvironmentId, InboxListResult] {
  return [
    EnvironmentId.make(env),
    { accountId, viewer: "user", entries, projectId: null, hasMore: false },
  ];
}

describe("GitHub inbox", () => {
  it("routes once by first complete rule and retains uncounted items in the fallback", () => {
    const items = inboxItems(
      [
        page([
          entry,
          { ...entry, number: 8, reason: "mention" },
          { ...entry, number: 9, repository: "elsewhere/app" },
          { ...entry, number: 10, reason: "subscribed" },
        ]),
      ],
      {},
    );
    const result = groupInboxItems(settings, items);
    expect(result.groups.map(({ items }) => items.map(({ number }) => number))).toEqual([
      [7, 8],
      [9, 10],
    ]);
    expect(result.count).toBe(2);
    expect(result.counts.get("other")).toBe(2);
  });

  it("keeps different notification subjects on the same repository distinct by thread", () => {
    const release = { ...entry, type: "notification" as const, number: 0, subjectType: "Release" };
    const pages = [page([release, { ...release, threadId: "82", subjectType: "Discussion" }])];
    const items = inboxItems(pages, {});
    expect(items).toHaveLength(2);
    expect(
      inboxItems(pages, updateInboxHistory({}, items[0]!, "done")).map((i) => i.threadId),
    ).toEqual(["82"]);
  });

  it("matches type conditions on notification subjects and the legacy notification value", () => {
    const release = { ...entry, type: "notification" as const, number: 0, subjectType: "Release" };
    const pages = [page([release, { ...release, threadId: "82", subjectType: "Discussion" }])];
    const items = inboxItems(pages, {});
    const count = (values: string[]) =>
      groupInboxItems(
        {
          ...settings,
          rules: [{ id: "t", groupId: "reviews", conditions: [{ kind: "type", values }] }],
        },
        items,
      ).groups.find(({ group }) => group.id === "reviews")?.items.length;
    expect(count(["Release"])).toBe(1);
    expect(count(["release", "Discussion"])).toBe(2);
    expect(count(["notification"])).toBe(2);
    expect(count(["pullRequest"])).toBe(0);
  });

  it("matches state and review conditions only when the data is known", () => {
    const items = inboxItems(
      [
        page([
          { ...entry, number: 1, state: "draft", reviewDecision: "changesRequested" },
          { ...entry, number: 2, state: "merged", reviewDecision: "approved" },
          { ...entry, number: 3 },
        ]),
      ],
      {},
    );
    const numbers = (kind: "state" | "review", values: string[]) =>
      groupInboxItems(
        {
          ...settings,
          rules: [{ id: "r", groupId: "reviews", conditions: [{ kind, values }] }],
        },
        items,
      )
        .groups.find(({ group }) => group.id === "reviews")
        ?.items.map((item) => item.number)
        .sort();
    expect(numbers("state", ["draft", "merged"])).toEqual([1, 2]);
    expect(numbers("state", ["open"])).toEqual([]);
    expect(numbers("review", ["approved"])).toEqual([2]);
    expect(numbers("review", ["changesRequested", "reviewRequired"])).toEqual([1]);
  });

  it("requests only specific teams named by mention conditions", () => {
    const withValues = (values: string[]): InboxSettings => ({
      ...settings,
      rules: [{ id: "r", groupId: "reviews", conditions: [{ kind: "ping", values }] }],
    });
    expect(
      mentionedTeamTargets(withValues(["mention", "anyTeam:mention", "octo-org/a:reviewRequest"])),
    ).toEqual([]);
    expect(mentionedTeamTargets(withValues(["Octo-Org/B:mention", "octo-org/a:mention"]))).toEqual([
      "octo-org/a",
      "octo-org/b",
    ]);
  });

  it("matches team pings by target and keeps the original bare values personal", () => {
    const items = inboxItems(
      [
        page([
          { ...entry, number: 1, reason: "team_mention", mentionedTeams: ["octo-org/reviewers"] },
          { ...entry, number: 2, reason: "team_mention" },
          { ...entry, number: 3, reason: "mention", mentionedAt: entry.updatedAt },
          {
            ...entry,
            number: 4,
            reason: "review_requested",
            reviewRequestedTeams: ["octo-org/reviewers"],
          },
        ]),
      ],
      {},
    );
    const numbers = (kind: "ping" | "newPing", values: string[]) =>
      groupInboxItems(
        {
          ...settings,
          rules: [{ id: "r", groupId: "reviews", conditions: [{ kind, values }] }],
        },
        items,
      )
        .groups.find(({ group }) => group.id === "reviews")
        ?.items.map((item) => item.number)
        .sort();
    expect(numbers("ping", ["mention"])).toEqual([3]);
    expect(numbers("ping", ["me:mention"])).toEqual([3]);
    expect(numbers("ping", ["anyTeam:mention"])).toEqual([1, 2]);
    expect(numbers("ping", ["octo-org/reviewers:mention"])).toEqual([1]);
    expect(numbers("ping", ["octo-org/other:mention"])).toEqual([]);
    expect(numbers("ping", ["anyTeam:reviewRequest"])).toEqual([4]);
    expect(numbers("newPing", ["octo-org/reviewers:reviewRequest"])).toEqual([4]);
    expect(numbers("ping", ["reviewRequest"])).toEqual([4]);
  });

  it("restores the last handled revision on discard without turning old mentions into new pings", () => {
    const pages = [
      page([
        {
          ...entry,
          doneAt: entry.updatedAt,
          updatedAt: newer,
          mentionedAt: entry.updatedAt,
          reviewRequestedAt: newer,
        },
      ]),
    ];
    const [row] = inboxItems(pages, {});
    expect(row?.pings.toSorted()).toEqual(["mention", "reviewRequest"]);
    expect(row?.newPings).toEqual(["reviewRequest"]);
    const recorded = updateInboxHistory({}, row!, "done", "local");
    const restored = undoInboxDone(recorded, row!.id, newer);
    expect(undoInboxDone(recorded, row!.id, entry.updatedAt)).toBe(recorded);
    for (const history of [restored, recorded]) {
      expect(inboxItems(pages, history)[0]).toMatchObject({
        doneAt: entry.updatedAt,
        newPings: ["reviewRequest"],
      });
    }
    const returned = inboxItems(
      [
        page([
          {
            ...entry,
            updatedAt: "2026-01-03T00:00:00Z",
            doneAt: newer,
            mentionedAt: entry.updatedAt,
            reviewRequestedAt: newer,
          },
        ]),
      ],
      recorded,
    );
    expect(returned[0]?.newPings).toEqual([]);
  });

  it("keeps Later inside its group and clears it on fresh activity", () => {
    const pages = [page([entry, { ...entry, number: 8 }])];
    const [first] = inboxItems(pages, {});
    const history = updateInboxHistory({}, first!, "later");
    const items = inboxItems(pages, history);
    expect(groupInboxItems(settings, items).groups[0]?.items.map((item) => item.number)).toEqual([
      8, 7,
    ]);
    const undone = updateInboxHistory(history, items[0]!, "later");
    expect(inboxItems(pages, undone)[0]?.later).toBe(false);
    expect(inboxItems([page([{ ...entry, updatedAt: newer }])], history)[0]?.later).toBe(false);
  });

  it("retains historical pings after Done without promoting later comments to new requests", () => {
    const initial = inboxItems([page([entry])], {});
    const observed = rememberInboxPings({}, initial);
    const [item] = inboxItems([page([{ ...entry, reason: "comment" }])], observed);
    expect(item?.newPings).toEqual(["reviewRequest"]);
    expect(rememberInboxPings(observed, [item!])).toBe(observed);
    const history = updateInboxHistory(observed, item!, "done");
    expect(inboxItems([page([entry])], history)).toEqual([]);
    const returned = inboxItems(
      [page([{ ...entry, reason: "comment", updatedAt: newer }])],
      history,
    );
    expect(returned[0]).toMatchObject({ pings: ["reviewRequest"], newPings: [] });
    expect(groupInboxItems(settings, returned).count).toBe(0);
    expect(
      groupInboxItems(
        {
          ...settings,
          rules: [
            {
              id: "history",
              groupId: "reviews",
              conditions: [
                { kind: "ping", values: ["reviewRequest"] },
                { kind: "author", values: ["Alex"] },
                { kind: "type", values: ["pullRequest"] },
              ],
            },
          ],
        },
        returned,
      ).count,
    ).toBe(1);
  });

  it("retains every observed ping when environments report different reasons for the same item", () => {
    const mention = page([{ ...entry, reason: "mention" }]);
    const review = page([{ ...entry, updatedAt: newer }], "10", "remote");
    for (const pages of [
      [mention, review],
      [review, mention],
    ]) {
      const items = inboxItems(pages, {});
      expect(items).toHaveLength(1);
      expect(items[0]?.reason).toBe("review_requested");
      expect(items[0]?.newPings.toSorted()).toEqual(["mention", "reviewRequest"]);
      const history = rememberInboxPings({}, items);
      expect(inboxItems([review], history)[0]?.pings.toSorted()).toEqual([
        "mention",
        "reviewRequest",
      ]);
    }
  });

  it("merges overlapping pages and machines by GitHub account without losing a notification or reopening a dismissed extra", () => {
    const notification = { ...entry, projectId: ProjectId.make("matching") };
    const extra = { ...entry, threadId: null, reason: null, updatedAt: newer };
    for (const pages of [
      [page([extra]), page([notification], "10", "remote")],
      [page([notification]), page([extra], "10", "remote")],
    ]) {
      const items = inboxItems(pages, {});
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ threadId: "81", updatedAt: newer, projectId: "matching" });
      const history = updateInboxHistory({}, items[0]!, "done");
      expect(
        inboxItems([...pages, page([entry], "20", "work")], history).map((i) => i.accountId),
      ).toEqual(["20"]);
    }
  });
});
