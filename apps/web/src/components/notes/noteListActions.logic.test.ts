import { EnvironmentId, IssueTrackerKind, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildAddToTodayCommand, buildNoteStateCommand } from "./noteListActions.logic";

const first = { environmentId: EnvironmentId.make("remote"), projectId: ProjectId.make("tools") };
const second = { environmentId: EnvironmentId.make("local"), projectId: ProjectId.make("widgets") };
const reference = {
  ...first,
  tracker: IssueTrackerKind.make("notes"),
  host: "notes",
  scope: "notes",
  key: "relay",
};

describe("note list write inputs", () => {
  it.each(["Done", "Open"] as const)("addresses the note when setting its state to %s", (state) => {
    expect(buildNoteStateCommand(reference, state)).toEqual({
      environmentId: "remote",
      input: {
        projectId: "tools",
        tracker: "notes",
        host: "notes",
        scope: "notes",
        key: "relay",
        state,
      },
    });
  });

  it("addresses the note with any previous state name when restoring it", () => {
    expect(buildNoteStateCommand(reference, "In progress").input.state).toBe("In progress");
  });

  it("creates a title-only note in the named group's first row's project and environment", () => {
    expect(
      buildAddToTodayCommand(
        { repository: "acme/tools", rows: [first, second] },
        "  Check the relay  ",
      ),
    ).toEqual({
      environmentId: "remote",
      input: {
        projectId: "tools",
        tracker: "notes",
        host: "notes",
        scope: "notes",
        title: "Check the relay",
        body: "",
        labels: [],
        assignees: [],
        repository: "acme/tools",
      },
    });
  });

  it("omits the repository for the null group", () => {
    expect(buildAddToTodayCommand({ repository: null, rows: [second] }, "Order adapters")).toEqual({
      environmentId: "local",
      input: {
        projectId: "widgets",
        tracker: "notes",
        host: "notes",
        scope: "notes",
        title: "Order adapters",
        body: "",
        labels: [],
        assignees: [],
      },
    });
  });

  it.each(["", " \t  "])("rejects a blank title %j", (title) => {
    expect(buildAddToTodayCommand({ repository: null, rows: [first] }, title)).toBeNull();
  });

  it("rejects a group with no row to route the create", () => {
    expect(buildAddToTodayCommand({ repository: "acme/tools", rows: [] }, "A")).toBeNull();
  });

  it.each([1, 1024])("accepts a title of %s characters", (length) => {
    const title = "a".repeat(length);
    expect(buildAddToTodayCommand({ repository: null, rows: [first] }, title)?.input.title).toBe(
      title,
    );
  });

  it("rejects a title one character over the limit", () => {
    expect(
      buildAddToTodayCommand({ repository: null, rows: [first] }, "a".repeat(1025)),
    ).toBeNull();
  });
});
