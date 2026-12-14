import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId, type OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  isReusableActiveThread,
  matchActiveThreadForIssue,
  reusableActiveThreads,
} from "./botIssueTriageMatch.ts";

const PROJECT_A = ProjectId.make("project-a");
const PROJECT_B = ProjectId.make("project-b");
const NOW = Date.parse("2026-01-01T00:00:00.000Z");

function thread(
  id: string,
  overrides: {
    readonly title?: string;
    readonly branch?: string | null;
    readonly projectId?: ProjectId;
    readonly updatedAtMs?: number;
    readonly deletedAt?: DateTime.Utc | null;
    readonly archivedAt?: DateTime.Utc | null;
    readonly settledOverride?: "active" | "settled" | null;
    readonly settledAt?: DateTime.Utc | null;
    readonly lineage?: Partial<OrchestrationV2ThreadShell["lineage"]>;
    readonly workflowRun?: OrchestrationV2ThreadShell["workflowRun"];
    readonly delegatedFrom?: OrchestrationV2ThreadShell["delegatedFrom"];
    readonly issues?: ReadonlyArray<{
      readonly displayKey: string;
      readonly key: string;
      readonly title: string;
      readonly url: string;
      readonly tracker?: string;
      readonly host?: string;
      readonly scope?: string;
    }>;
  } = {},
): OrchestrationV2ThreadShell {
  const threadId = ThreadId.make(id);
  return {
    id: threadId,
    projectId: overrides.projectId ?? PROJECT_A,
    title: overrides.title ?? "Active thread",
    branch: overrides.branch ?? null,
    issues: overrides.issues ?? [],
    updatedAt: DateTime.makeUnsafe(overrides.updatedAtMs ?? NOW),
    deletedAt: overrides.deletedAt ?? null,
    archivedAt: overrides.archivedAt ?? null,
    settledOverride: overrides.settledOverride ?? null,
    settledAt: overrides.settledAt ?? null,
    lineage: {
      rootThreadId: threadId,
      parentThreadId: null,
      relationshipToParent: null,
      ...overrides.lineage,
    },
    ...(overrides.workflowRun === undefined ? {} : { workflowRun: overrides.workflowRun }),
    ...(overrides.delegatedFrom === undefined ? {} : { delegatedFrom: overrides.delegatedFrom }),
  } as unknown as OrchestrationV2ThreadShell;
}

const ISSUE = {
  title: "【资产盘点】导出excel内容优化",
  body: "列表导出内容需要优化。",
  url: "https://mep.sankuai.com/app/ones/space/1/workItem/requirement/detail/9",
  key: "9",
  displayKey: "W-9",
  tracker: "meituan",
  host: "mep.sankuai.com",
  scope: "1",
};

describe("matchActiveThreadForIssue", () => {
  it("matches an active asset-inventory thread and ignores a generic export thread", () => {
    const asset = thread("thread-asset", {
      title: "【资产盘点】功能开发",
      branch: "lg/asset-inventory-mvp",
    });
    const history = thread("thread-history", {
      title: "历史报表导出",
      branch: "lg/history-report-excel-export",
      updatedAtMs: NOW + 10_000,
    });

    const matched = matchActiveThreadForIssue(ISSUE, [history, asset]);
    expect(matched?.thread.id).toBe(asset.id);
    expect(matched?.strongIssueRefMatch).toBe(false);
    expect(matched?.reason).toContain("资产盘点");

    expect(matchActiveThreadForIssue(ISSUE, [history])).toBeNull();
    expect(
      matchActiveThreadForIssue({ ...ISSUE, title: "导出excel内容优化" }, [asset, history]),
    ).toBeNull();
  });

  it("treats a linked issue URL or display key reference as a strong match", () => {
    const linked = thread("thread-linked", {
      title: "Something else",
      issues: [
        {
          displayKey: "W-9",
          key: "9",
          title: "Earlier defect",
          url: ISSUE.url,
          tracker: "meituan",
          host: "mep.sankuai.com",
          scope: "1",
        },
      ],
    });
    const byUrl = matchActiveThreadForIssue(ISSUE, [linked]);
    expect(byUrl?.thread.id).toBe(linked.id);
    expect(byUrl?.strongIssueRefMatch).toBe(true);

    const byReference = matchActiveThreadForIssue(
      { ...ISSUE, title: "Follow up for W-9", url: "https://example.test/other", key: "10" },
      [linked],
    );
    expect(byReference?.thread.id).toBe(linked.id);
    expect(byReference?.strongIssueRefMatch).toBe(true);
  });

  it("does not treat short numeric keys or short #N references in the body as strong matches", () => {
    for (const [displayKey, key, body] of [
      ["#500", "500", "The API returned 500 while saving."],
      ["#404", "404", "Request failed with 404 on load."],
      ["#1", "1", "Item #1 in the list is broken."],
    ] as const) {
      const unrelated = thread("thread-unrelated", {
        title: "Unrelated work",
        issues: [
          {
            displayKey,
            key,
            title: "Earlier incident",
            url: "https://github.com/acme/app/issues/900",
            tracker: "github",
            host: "github.com",
            scope: "acme/app",
          },
        ],
      });
      const issue = {
        title: "Page fails",
        body,
        url: "https://github.com/acme/app/issues/901",
        key: "901",
        displayKey: "#901",
        tracker: "github",
        host: "github.com",
        scope: "acme/app",
      };
      expect(matchActiveThreadForIssue(issue, [unrelated])).toBeNull();
    }
  });

  it("matches long numeric ids and structured keys as strong body references", () => {
    const linked = thread("thread-linked", {
      title: "Something else",
      issues: [
        {
          displayKey: "#2048001",
          key: "2048001",
          title: "Earlier defect",
          url: "https://github.com/acme/app/issues/2048001",
          tracker: "github",
          host: "github.com",
          scope: "acme/app",
        },
        {
          displayKey: "ENG-123",
          key: "ENG-123",
          title: "Earlier task",
          url: "https://linear.app/acme/issue/ENG-123/earlier-task",
          tracker: "linear",
          host: "linear.app",
          scope: "acme",
        },
      ],
    });
    const numeric = matchActiveThreadForIssue(
      {
        title: "Follow up on #2048001",
        url: "https://github.com/acme/app/issues/2048002",
        key: "2048002",
        displayKey: "#2048002",
        tracker: "github",
        host: "github.com",
        scope: "acme/app",
      },
      [linked],
    );
    expect(numeric?.strongIssueRefMatch).toBe(true);
    const structured = matchActiveThreadForIssue(
      {
        title: "Follow up on ENG-123",
        url: "https://linear.app/acme/issue/ENG-124/follow-up",
        key: "ENG-124",
        displayKey: "ENG-124",
        tracker: "linear",
        host: "linear.app",
        scope: "acme",
      },
      [linked],
    );
    expect(structured?.strongIssueRefMatch).toBe(true);
  });

  it("does not match the same display key across different repositories", () => {
    const linked = thread("thread-linked", {
      title: "Other repo work",
      issues: [
        {
          displayKey: "#10",
          key: "10",
          title: "Repo A issue",
          url: "https://github.com/acme/repo-a/issues/10",
          tracker: "github",
          host: "github.com",
          scope: "acme/repo-a",
        },
      ],
    });
    const issue = {
      title: "Bug in repo B",
      body: "Follow up on #10 in the other repo.",
      url: "https://github.com/acme/repo-b/issues/10",
      key: "10",
      displayKey: "#10",
      tracker: "github",
      host: "github.com",
      scope: "acme/repo-b",
    };
    expect(matchActiveThreadForIssue(issue, [linked])).toBeNull();
  });

  it("matches a body URL after canonicalizing ONES drawer and detail links", () => {
    const linked = thread("thread-linked", {
      title: "Something else",
      issues: [
        {
          displayKey: "W-9",
          key: "9",
          title: "Earlier issue",
          url: "https://mep.sankuai.com/app/ones/space/1/workItem/requirement/detail/9",
          tracker: "meituan",
          host: "mep.sankuai.com",
          scope: "1",
        },
      ],
    });
    const issue = {
      title: "Follow up",
      body: "See https://mep.sankuai.com/app/ones/space/1/workItem/requirement?openDrawerIssueId=9&openDrawerSpaceId=1 for details.",
      url: "https://mep.sankuai.com/app/ones/space/1/workItem/requirement/detail/8",
      key: "8",
      displayKey: "W-8",
      tracker: "meituan",
      host: "mep.sankuai.com",
      scope: "1",
    };
    const matched = matchActiveThreadForIssue(issue, [linked]);
    expect(matched?.thread.id).toBe(linked.id);
    expect(matched?.strongIssueRefMatch).toBe(true);
  });

  it("ignores generic ASCII bracket tags like [BUG] and [UI]", () => {
    const debugThread = thread("thread-debug", { title: "debug logging helper", branch: null });
    expect(
      matchActiveThreadForIssue(
        {
          title: "[BUG] save fails",
          body: "",
          url: "https://github.com/acme/app/issues/1",
          key: "1",
          displayKey: "#1",
          tracker: "github",
          host: "github.com",
          scope: "acme/app",
        },
        [debugThread],
      ),
    ).toBeNull();
    const buildThread = thread("thread-build", { title: "build pipeline", branch: null });
    expect(
      matchActiveThreadForIssue(
        {
          title: "[UI] settings panel",
          body: "",
          url: "https://github.com/acme/app/issues/2",
          key: "2",
          displayKey: "#2",
          tracker: "github",
          host: "github.com",
          scope: "acme/app",
        },
        [buildThread],
      ),
    ).toBeNull();
  });

  it("requires a clear margin when several threads share the same module", () => {
    const first = thread("thread-one", {
      title: "【资产盘点】功能开发",
      updatedAtMs: NOW,
    });
    const second = thread("thread-two", {
      title: "【资产盘点】接口优化",
      updatedAtMs: NOW + 1_000,
    });
    expect(matchActiveThreadForIssue(ISSUE, [first, second])).toBeNull();
  });
});

describe("isReusableActiveThread", () => {
  const settings = { botThreadId: ThreadId.make("thread-bot") };
  const candidates = new Set([PROJECT_A]);
  const botProjects = new Set([PROJECT_B]);

  it("rejects inactive, bot-owned, child, and bot-workspace threads", () => {
    const valid = thread("thread-valid");
    expect(isReusableActiveThread(valid, settings, candidates, botProjects)).toBe(true);

    const rejected = [
      thread("thread-deleted", { deletedAt: DateTime.makeUnsafe(NOW) }),
      thread("thread-archived", { archivedAt: DateTime.makeUnsafe(NOW) }),
      thread("thread-settled", { settledOverride: "settled" }),
      thread("thread-settled-at", { settledAt: DateTime.makeUnsafe(NOW) }),
      thread("thread-bot"),
      thread("bot:lane:thread-target"),
      thread("thread-subagent", { lineage: { relationshipToParent: "subagent" } }),
      thread("thread-sidechat", { lineage: { sideChat: true } }),
      thread("thread-workflow", { workflowRun: {} as never }),
      thread("thread-delegated", { delegatedFrom: {} as never }),
      thread("thread-bot-project", { projectId: PROJECT_B }),
      thread("thread-other-project", { projectId: ProjectId.make("project-c") }),
    ];
    for (const shell of rejected) {
      expect(isReusableActiveThread(shell, settings, candidates, botProjects)).toBe(false);
    }
    expect(
      isReusableActiveThread(
        thread("thread-already-active", { settledOverride: "active" }),
        settings,
        candidates,
        botProjects,
      ),
    ).toBe(true);
  });

  it("sorts by updatedAt and keeps at most fifteen threads", () => {
    const shells = Array.from({ length: 18 }, (_, index) =>
      thread(`thread-${index}`, { updatedAtMs: NOW + index * 1_000 }),
    );
    const selected = reusableActiveThreads(shells, settings, candidates, botProjects);
    expect(selected).toHaveLength(15);
    expect(selected[0]?.id).toBe(ThreadId.make("thread-17"));
    expect(selected[14]?.id).toBe(ThreadId.make("thread-3"));
  });
});
