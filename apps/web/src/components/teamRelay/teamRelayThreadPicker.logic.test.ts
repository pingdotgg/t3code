import { describe, expect, it } from "vite-plus/test";

import { threadPickerSections, type PickerThread } from "./teamRelayThreadPicker.logic";

const thread = (id: string, overrides: Partial<PickerThread> = {}): PickerThread => ({
  id,
  projectId: "p1",
  title: `Thread ${id}`,
  branch: null,
  pinnedAt: null,
  updatedAt: `2026-12-1${id.length}T00:00:00.000Z`,
  archivedAt: null,
  deletedAt: null,
  hasActionableProposedPlan: false,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  pendingSubagentRequest: null,
  interactionMode: "default",
  latestRun: null,
  runtime: null,
  remoteWorking: false,
  ...overrides,
});

const projects = [
  { id: "p1", title: "Web", bots: false },
  { id: "p2", title: "Api", bots: false },
  { id: "bots", title: "Bots", bots: true },
];

describe("threadPickerSections", () => {
  it("leaves out bots, bot threads, archived and deleted threads", () => {
    const sections = threadPickerSections({
      threads: [
        thread("ok"),
        thread("thread:bot:x"),
        thread("inbots", { projectId: "bots" }),
        thread("old", { archivedAt: "2026-12-01T00:00:00.000Z" }),
        thread("gone", { deletedAt: "2026-12-01T00:00:00.000Z" }),
        thread("orphan", { projectId: "missing" }),
      ],
      projects,
      query: "",
    });
    expect(sections.recent.map((t) => t.id)).toEqual(["ok"]);
    expect(sections.byProject.map((g) => g.project.id)).toEqual(["p1"]);
  });

  it("groups pinned, working, recent and by project", () => {
    const sections = threadPickerSections({
      threads: [
        thread("a", { pinnedAt: "2026-12-02T00:00:00.000Z" }),
        thread("bb", { projectId: "p2", remoteWorking: true }),
        thread("ccc"),
      ],
      projects,
      query: "",
    });
    expect(sections.pinned.map((t) => t.id)).toEqual(["a"]);
    expect(sections.working.map((t) => t.id)).toEqual(["bb"]);
    expect(sections.recent.map((t) => t.id)).toEqual(["ccc", "bb", "a"]);
    expect(sections.byProject.map((g) => [g.project.title, g.threads.map((t) => t.id)])).toEqual([
      ["Api", ["bb"]],
      ["Web", ["ccc", "a"]],
    ]);
  });

  it("searches title, branch and project into one list", () => {
    const sections = threadPickerSections({
      threads: [
        thread("a", { title: "Fix login" }),
        thread("bb", { branch: "feat/LOGIN-2" }),
        thread("ccc", { projectId: "p2" }),
      ],
      projects,
      query: " login ",
    });
    expect(sections.recent.map((t) => t.id)).toEqual(["bb", "a"]);
    expect(sections.pinned).toEqual([]);
    expect(
      threadPickerSections({
        threads: [thread("ccc", { projectId: "p2" })],
        projects,
        query: "api",
      }).recent,
    ).toHaveLength(1);
  });
});
