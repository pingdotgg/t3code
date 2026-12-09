import { EnvironmentId, ProjectId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { countNeedsYou } from "./needsYou.logic";
import { makeThreadFixture, type ThreadFixtureOverrides } from "../../test-fixtures";
import type { SidebarThreadSummary } from "../../types";
import {
  countLensMatches,
  EMPTY_LENS,
  isLensFiltering,
  isProjectOptionChosen,
  lensProjectNames,
  lensProjectOptions,
  legacyFilterFor,
  lensMatchesNeedsYou,
  needsYouLens,
  sameLensFilter,
  threadStatusFilterOf,
  toggleLensValue,
  toggleProjectOption,
  unknownProjectIds,
  viewLens,
  activeFilterCount,
  effectiveListOrder,
} from "./threadListLens";

function thread(id: string, overrides: ThreadFixtureOverrides = {}): SidebarThreadSummary {
  return makeThreadFixture({
    id: ThreadId.make(id),
    projectId: ProjectId.make("project-1"),
    ...overrides,
  });
}

const runtime = (status: string, extra: object = {}) =>
  ({
    status,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: "2026-03-09T10:05:00.000Z",
    ...extra,
  }) as unknown as NonNullable<SidebarThreadSummary["runtime"]>;

const completedRun = {
  id: RunId.make("run-1"),
  status: "completed",
  requestedAt: "2026-03-09T10:00:00.000Z",
  startedAt: "2026-03-09T10:00:01.000Z",
  completedAt: "2026-03-09T10:05:00.000Z",
} as unknown as NonNullable<SidebarThreadSummary["latestRun"]>;

describe("threadStatusFilterOf", () => {
  it("puts failed and usage-limited threads in blocked", () => {
    expect(threadStatusFilterOf(thread("a", { runtime: runtime("failed") }))).toBe("blocked");
    expect(
      threadStatusFilterOf(
        thread("b", { runtime: runtime("failed", { lastErrorClass: "usage_limit" }) }),
      ),
    ).toBe("blocked");
  });

  it("puts approvals, input requests and guest requests in needs-input", () => {
    expect(threadStatusFilterOf(thread("a", { hasPendingApprovals: true }))).toBe("needs-input");
    expect(threadStatusFilterOf(thread("b", { hasPendingUserInput: true }))).toBe("needs-input");
    expect(threadStatusFilterOf(thread("c", { pendingGuestMessageCount: 1 }))).toBe("needs-input");
  });

  it("puts preparing, running and waiting-on-another-thread in working", () => {
    expect(threadStatusFilterOf(thread("a", { runtime: runtime("preparing") }))).toBe("working");
    expect(threadStatusFilterOf(thread("b", { runtime: runtime("running") }))).toBe("working");
    expect(
      threadStatusFilterOf(thread("c", { runtime: runtime("running"), blockedOnThreadWait: true })),
    ).toBe("working");
  });

  it("splits a finished thread into done while unseen and idle once seen", () => {
    const unseen = thread("a", {
      latestRun: completedRun,
      lastVisitedAt: "2026-03-09T10:00:00.000Z",
    });
    const seen = thread("b", {
      latestRun: completedRun,
      lastVisitedAt: "2026-03-09T11:00:00.000Z",
    });
    expect(threadStatusFilterOf(unseen)).toBe("done");
    expect(threadStatusFilterOf(seen)).toBe("idle");
    expect(threadStatusFilterOf(thread("c"))).toBe("idle");
  });
});

describe("needs-you lenses", () => {
  it("maps each rail filter to its statuses, and back only for an exact match", () => {
    expect(needsYouLens("all").statuses).toEqual(["needs-input", "blocked", "done"]);
    expect(needsYouLens("waiting").statuses).toEqual(["needs-input"]);
    for (const filter of ["all", "blocked", "waiting", "done"] as const) {
      expect(lensMatchesNeedsYou(needsYouLens(filter))).toBe(filter);
    }
    expect(lensMatchesNeedsYou({ ...EMPTY_LENS, statuses: ["blocked", "working"] })).toBeNull();
    expect(
      lensMatchesNeedsYou({ ...needsYouLens("blocked"), projectIds: ["project-1"] }),
    ).toBeNull();
    expect(lensMatchesNeedsYou(EMPTY_LENS)).toBeNull();
  });

  it("ignores order when matching a rail filter", () => {
    expect(lensMatchesNeedsYou({ ...needsYouLens("done"), order: "created" })).toBe("done");
  });

  it("names the closest rail filter for builds that only read filter", () => {
    expect(legacyFilterFor(["blocked"])).toBe("blocked");
    expect(legacyFilterFor(["needs-input"])).toBe("waiting");
    expect(legacyFilterFor(["done"])).toBe("done");
    expect(legacyFilterFor(["blocked", "done"])).toBe("all");
    expect(legacyFilterFor(["working"])).toBe("all");
    expect(legacyFilterFor([])).toBe("all");
  });
});

describe("viewLens", () => {
  it("reads a view saved before status and project sets from its filter and project", () => {
    expect(
      viewLens({ id: "v", name: "B", kind: "threads", filter: "blocked", projectId: "p1" }),
    ).toEqual({ statuses: ["blocked"], projectIds: ["p1"], order: "manual" });
    expect(viewLens({ id: "v", name: "A", kind: "threads", filter: "all" })).toEqual({
      statuses: ["needs-input", "blocked", "done"],
      projectIds: [],
      order: "manual",
    });
  });

  it("lets the status set, project set and order supersede filter and projectId", () => {
    expect(
      viewLens({
        id: "v",
        name: "Mine",
        kind: "threads",
        filter: "all",
        projectId: "p1",
        statuses: [],
        projectIds: ["p2", "p3"],
        order: "activity",
      }),
    ).toEqual({ statuses: [], projectIds: ["p2", "p3"], order: "activity" });
  });
});

describe("lens helpers", () => {
  it("filters only with a status or a project; order alone does not filter", () => {
    expect(isLensFiltering(EMPTY_LENS)).toBe(false);
    expect(isLensFiltering({ ...EMPTY_LENS, order: "created" })).toBe(false);
    expect(isLensFiltering({ ...EMPTY_LENS, statuses: ["idle"] })).toBe(true);
    expect(isLensFiltering({ ...EMPTY_LENS, projectIds: ["p1"] })).toBe(true);
  });

  it("compares status and project sets whatever their order", () => {
    expect(
      sameLensFilter(
        { ...EMPTY_LENS, statuses: ["done", "blocked"], projectIds: ["b", "a"] },
        { ...EMPTY_LENS, statuses: ["blocked", "done"], projectIds: ["a", "b"], order: "created" },
      ),
    ).toBe(true);
    expect(sameLensFilter(needsYouLens("done"), needsYouLens("blocked"))).toBe(false);
  });

  it("toggles a value in or out of a list", () => {
    expect(toggleLensValue(["a"], "b")).toEqual(["a", "b"]);
    expect(toggleLensValue(["a", "b"], "a")).toEqual(["b"]);
  });
});

describe("countLensMatches", () => {
  const parent = thread("parent", { hasPendingApprovals: true });
  const child = thread("child", {
    environmentId: parent.environmentId,
    hasPendingUserInput: true,
    lineage: {
      rootThreadId: parent.lineage.rootThreadId,
      parentThreadId: parent.id,
      relationshipToParent: "subagent",
    },
  });
  const threads = [
    parent,
    child,
    thread("blocked", { runtime: runtime("failed") }),
    thread("working", { runtime: runtime("running") }),
    thread("idle"),
    thread("other-env", {
      environmentId: EnvironmentId.make("env-b"),
      hasPendingApprovals: true,
    }),
  ];

  it("counts a needs-input chain once, as the rail does for every rail filter", () => {
    const rail = countNeedsYou(threads);
    for (const filter of ["all", "blocked", "waiting", "done"] as const) {
      expect(countLensMatches(threads, needsYouLens(filter).statuses)).toBe(rail[filter]);
    }
    expect(countLensMatches(threads, ["needs-input"])).toBe(2);
  });

  it("counts the other statuses plainly, and every thread for no status", () => {
    expect(countLensMatches(threads, ["working", "idle"])).toBe(2);
    expect(countLensMatches(threads, [])).toBe(threads.length);
  });
});

describe("project options", () => {
  const options = lensProjectOptions([
    {
      projectKey: "g1",
      displayName: "Vantage",
      archived: false,
      memberProjectRefs: [{ projectId: "p1" }, { projectId: "p1" }, { projectId: "p2" }],
    },
    {
      projectKey: "g2",
      displayName: "Tools",
      archived: false,
      memberProjectRefs: [{ projectId: "p3" }],
    },
    {
      projectKey: "g3",
      displayName: "Old",
      archived: true,
      memberProjectRefs: [{ projectId: "p4" }],
    },
  ]);

  it("offers each unarchived group with its distinct project ids", () => {
    expect(options).toEqual([
      { key: "g1", label: "Vantage", projectIds: ["p1", "p2"] },
      { key: "g2", label: "Tools", projectIds: ["p3"] },
    ]);
  });

  it("chooses and drops every id of a group together", () => {
    const vantage = options[0]!;
    const chosen = toggleProjectOption(["p3"], vantage);
    expect(chosen).toEqual(["p3", "p1", "p2"]);
    expect(isProjectOptionChosen(vantage, chosen)).toBe(true);
    expect(toggleProjectOption(chosen, vantage)).toEqual(["p3"]);
  });

  it("reads a group with only some ids chosen as chosen, so unticking drops the rest", () => {
    const vantage = options[0]!;
    expect(isProjectOptionChosen(vantage, ["p1"])).toBe(true);
    expect(toggleProjectOption(["p1", "p3"], vantage)).toEqual(["p3"]);
  });

  it("lists chosen ids no offered group covers, such as an archived project's", () => {
    expect(unknownProjectIds(["p1", "p4", "gone", "gone"], options)).toEqual(["p4", "gone"]);
  });

  it("names chosen groups and counts ids no loaded group covers", () => {
    expect(lensProjectNames(["p1", "p2", "gone"], options)).toEqual({
      names: ["Vantage"],
      unknownCount: 1,
    });
  });
});

describe("effectiveListOrder", () => {
  it("uses an applied view's own order, else the saved sort", () => {
    expect(effectiveListOrder("created", "activity")).toBe("created");
    // A view saved before views had an order, or under Manual, chose no sort: it follows the
    // saved sort instead of forcing Manual over it.
    expect(effectiveListOrder(undefined, "activity")).toBe("activity");
    expect(effectiveListOrder("manual", "activity")).toBe("activity");
    expect(effectiveListOrder("manual", "manual")).toBe("manual");
  });
});

describe("activeFilterCount", () => {
  const options = [
    { key: "a", label: "A", projectIds: ["a1", "a2"] },
    { key: "b", label: "B", projectIds: ["b1"] },
  ];
  it("counts each chip the lens shows", () => {
    expect(activeFilterCount(EMPTY_LENS, options)).toBe(0);
    // The rail's whole needs-you set reads as one filter.
    expect(activeFilterCount(needsYouLens("all"), options)).toBe(1);
    expect(
      activeFilterCount(
        { ...EMPTY_LENS, statuses: ["working", "idle"], projectIds: ["a1"] },
        options,
      ),
    ).toBe(3);
    // Ids of projects no longer offered share one chip.
    expect(
      activeFilterCount({ ...EMPTY_LENS, projectIds: ["b1", "gone-1", "gone-2"] }, options),
    ).toBe(2);
  });
});
