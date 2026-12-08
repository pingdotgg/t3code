import { describe, expect, it } from "vite-plus/test";

import {
  addIssueBlocker,
  appendIssuePlanItem,
  buildIssueDependencyGraph,
  buildIssuePlanBody,
  dependencyNeighborhood,
  formatBlockerRef,
  issueNeedsClarification,
  labelsForWorkflowStage,
  parseIssuePlan,
  removeIssueBlocker,
  resolveIssueWorkflowStage,
  summarizeIssuePlan,
  toggleIssuePlanCheckbox,
  visibleIssueLabels,
  wouldCreateDependencyCycle,
} from "./issuePlanning.ts";

describe("issuePlanning workflow stages", () => {
  it("maps labels, open questions, and closed state to workflow stages", () => {
    expect(resolveIssueWorkflowStage({ state: { category: "closed" }, labels: [] })).toBe("done");
    expect(
      resolveIssueWorkflowStage({
        state: { category: "open" },
        labels: [{ name: "status::backlog" }],
      }),
    ).toBe("idea");
    expect(
      resolveIssueWorkflowStage({
        state: { category: "open" },
        labels: [{ name: "status::discussing" }],
      }),
    ).toBe("discussing");
    expect(
      resolveIssueWorkflowStage({
        state: { category: "open" },
        labels: [{ name: "status::todo" }],
      }),
    ).toBe("ready");
    expect(
      resolveIssueWorkflowStage({
        state: { category: "open" },
        labels: [{ name: "status::review" }],
      }),
    ).toBe("doing");
    expect(
      resolveIssueWorkflowStage({
        state: { category: "open" },
        labels: [],
        plan: {
          openQuestionsTotal: 2,
          openQuestionsResolved: 1,
          tasksTotal: 0,
          tasksDone: 0,
          blockedBy: [],
        },
      }),
    ).toBe("discussing");
  });

  it("flags open ideas, discussing issues, and unresolved questions as needing clarification", () => {
    expect(
      issueNeedsClarification({
        state: { category: "open" },
        labels: [{ name: "status::ready" }],
        plan: {
          openQuestionsTotal: 1,
          openQuestionsResolved: 0,
          tasksTotal: 2,
          tasksDone: 0,
          blockedBy: [],
        },
      }),
    ).toBe(true);
    expect(
      issueNeedsClarification({
        state: { category: "open" },
        labels: [{ name: "status::ready" }],
        plan: {
          openQuestionsTotal: 1,
          openQuestionsResolved: 1,
          tasksTotal: 2,
          tasksDone: 0,
          blockedBy: [],
        },
      }),
    ).toBe(false);
    expect(
      issueNeedsClarification({
        state: { category: "closed" },
        labels: [{ name: "status::discussing" }],
      }),
    ).toBe(false);
  });

  it("replaces workflow labels without disturbing other labels", () => {
    expect(labelsForWorkflowStage(["bug", "status::todo", "area::web"], "doing")).toEqual([
      "bug",
      "area::web",
      "status::doing",
    ]);
    expect(labelsForWorkflowStage(["bug", "status::doing"], "done")).toEqual(["bug"]);
    expect(
      visibleIssueLabels([
        { name: "status::doing" },
        { name: "status::review" },
        { name: "priority::high" },
      ]).map((l) => l.name),
    ).toEqual(["status::review", "priority::high"]);
  });
});

describe("issuePlanning markdown parsing and editing", () => {
  const sample = [
    "Rough idea for a visual issue board.",
    "",
    "## 待讨论 / Open Questions",
    "- [ ] Where does the board live?",
    "- [x] Use GitHub & GitLab as source of truth",
    "",
    "## 任务拆解",
    "- [x] Parse markdown plan",
    "- [ ] Build board view",
    "",
    "## 依赖",
    "- Blocked by #12 — needs contract first",
    "- owner/other#34",
    "- https://gitlab.example.com/team/app/-/issues/56",
    "",
    "```markdown",
    "- [ ] ignored inside code block",
    "Blocked by #999",
    "```",
  ].join("\n");

  it("parses open questions, tasks, and dependencies while ignoring code fences", () => {
    const parsed = parseIssuePlan(sample);
    expect(parsed.openQuestions).toHaveLength(2);
    expect(parsed.openQuestions[0]).toMatchObject({
      text: "Where does the board live?",
      checked: false,
    });
    expect(parsed.openQuestions[1]).toMatchObject({
      text: "Use GitHub & GitLab as source of truth",
      checked: true,
    });
    expect(parsed.tasks).toHaveLength(2);
    expect(parsed.summary).toEqual({
      openQuestionsTotal: 2,
      openQuestionsResolved: 1,
      tasksTotal: 2,
      tasksDone: 1,
      blockedBy: ["#12", "owner/other#34", "team/app#56"],
    });
    expect(parsed.dependencies[0]?.reason).toBe("needs contract first");
  });

  it("returns undefined summary for plain descriptions without planning metadata", () => {
    expect(summarizeIssuePlan("Just a normal bug report.")).toBeUndefined();
    expect(summarizeIssuePlan("")).toBeUndefined();
  });

  it("toggles checkboxes, appends items, and adds/removes blockers cleanly", () => {
    const parsed = parseIssuePlan(sample);
    const toggled = toggleIssuePlanCheckbox(sample, parsed.openQuestions[0]!.lineIndex);
    expect(parseIssuePlan(toggled).summary.openQuestionsResolved).toBe(2);

    const withQuestion = appendIssuePlanItem("Base note", "question", "Should we add mobile?");
    expect(withQuestion).toContain("## Open Questions\n- [ ] Should we add mobile?");

    const withTask = appendIssuePlanItem(withQuestion, "task", "Wire MCP tool");
    expect(withTask).toContain("## Tasks\n- [ ] Wire MCP tool");

    const withBlocker = addIssueBlocker(withTask, "#7", { reason: "schema change" });
    expect(parseIssuePlan(withBlocker).summary.blockedBy).toEqual(["#7"]);
    expect(addIssueBlocker(withBlocker, "owner/repo#7", { issueScope: "owner/repo" })).toBe(
      withBlocker,
    );

    const removed = removeIssueBlocker(withBlocker, "#7", "owner/repo");
    expect(parseIssuePlan(removed).summary.blockedBy).toEqual([]);
    expect(removed).not.toContain("## Dependencies");
  });

  it("builds structured markdown for quick creation", () => {
    const body = buildIssuePlanBody({
      description: "Track raw ideas cleanly.",
      openQuestions: ["Need drag & drop?"],
      tasks: ["Add board view"],
      blockedBy: ["#3"],
    });
    expect(parseIssuePlan(body).summary).toEqual({
      openQuestionsTotal: 1,
      openQuestionsResolved: 0,
      tasksTotal: 1,
      tasksDone: 0,
      blockedBy: ["#3"],
    });
  });
});

describe("issuePlanning dependency graph", () => {
  const makeIssue = (
    key: string,
    opts?: {
      scope?: string;
      closed?: boolean;
      labels?: ReadonlyArray<string>;
      blockedBy?: ReadonlyArray<string>;
    },
  ) => {
    const scope = opts?.scope ?? "acme/app";
    return {
      id: `${scope}#${key}`,
      scope,
      key,
      displayKey: `#${key}`,
      state: { category: opts?.closed ? ("closed" as const) : ("open" as const) },
      labels: (opts?.labels ?? []).map((name) => ({ name })),
      plan: opts?.blockedBy
        ? {
            openQuestionsTotal: 0,
            openQuestionsResolved: 0,
            tasksTotal: 0,
            tasksDone: 0,
            blockedBy: opts.blockedBy,
          }
        : undefined,
    };
  };

  it("computes layers, readiness, unlocks, critical path, and prevents cycles", () => {
    const issues = [
      makeIssue("1", { labels: ["status::doing"] }),
      makeIssue("2", { labels: ["status::ready"], blockedBy: ["#1"] }),
      makeIssue("3", { labels: ["status::idea"], blockedBy: ["#2"] }),
      makeIssue("4", { closed: true }),
      makeIssue("5", { labels: ["status::ready"], blockedBy: ["#4"] }),
    ];
    const graph = buildIssueDependencyGraph(issues);

    expect(graph.criticalPath).toEqual(["acme/app#1", "acme/app#2", "acme/app#3"]);
    expect(graph.nodeById.get("acme/app#1")).toMatchObject({
      layer: 0,
      readiness: "active",
      unlocks: 2,
      critical: true,
    });
    expect(graph.nodeById.get("acme/app#2")).toMatchObject({
      layer: 1,
      readiness: "blocked",
      unlocks: 1,
      critical: true,
    });
    expect(graph.nodeById.get("acme/app#5")).toMatchObject({
      layer: 1,
      readiness: "ready",
      openBlockerIds: [],
    });

    expect(wouldCreateDependencyCycle(graph, "acme/app#3", "acme/app#1")).toBe(true);
    expect(wouldCreateDependencyCycle(graph, "acme/app#5", "acme/app#3")).toBe(false);

    const hood = dependencyNeighborhood(graph, "acme/app#2");
    expect([...hood.up]).toEqual(["acme/app#1"]);
    expect([...hood.down]).toEqual(["acme/app#3"]);
    expect(formatBlockerRef(issues[0]!, "acme/app")).toBe("#1");
    expect(formatBlockerRef(issues[0]!, "acme/other")).toBe("acme/app#1");
  });

  it("handles existing cycles gracefully without infinite recursion", () => {
    const issues = [makeIssue("1", { blockedBy: ["#2"] }), makeIssue("2", { blockedBy: ["#1"] })];
    const graph = buildIssueDependencyGraph(issues);
    expect(graph.cycles).toHaveLength(1);
    expect(graph.nodes).toHaveLength(2);
  });
});
