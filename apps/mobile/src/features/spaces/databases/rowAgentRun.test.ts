import { EnvironmentId, ProjectId, ThreadId } from "@t2code/contracts/baseSchemas";
import { SpaceDataSourceId, SpacePageId, SpacePropertyId } from "@t2code/contracts/spaces";
import { describe, expect, it } from "vite-plus/test";

import { buildRowRunInput, rowRunAvailability, rowRunTarget } from "./rowAgentRun";

const environmentId = EnvironmentId.make("env-a");
const ids = {
  environmentId,
  dataSourceId: SpaceDataSourceId.make("ds"),
  pageId: SpacePageId.make("row"),
  propertyId: SpacePropertyId.make("prop"),
};
const project = (id: string) => ({
  id: ProjectId.make(id),
  environmentId,
  title: id,
  workspaceRoot: `/work/${id}`,
  archivedAt: null,
});

describe("rowRunAvailability", () => {
  const ready = { databaseAgentButtons: true, canOperate: true, template: false, prompt: "Triage" };

  it("is ready with the flag, permission and a prompt", () => {
    expect(rowRunAvailability(ready)).toBe("ready");
  });

  it("explains why a button cannot run", () => {
    expect(rowRunAvailability({ ...ready, databaseAgentButtons: false })).toBe("unsupported");
    expect(rowRunAvailability({ ...ready, template: true })).toBe("template");
    expect(rowRunAvailability({ ...ready, prompt: "  " })).toBe("no_prompt");
    expect(rowRunAvailability({ ...ready, canOperate: false })).toBe("forbidden");
  });
});

describe("rowRunTarget", () => {
  const base = { shells: [], projects: [project("p1"), project("p2")], environmentId };

  it("uses the row-run memory, not the ask memory", () => {
    const remembered = {
      [environmentId]: { kind: "new", projectId: ProjectId.make("p2") },
    } as const;
    expect(rowRunTarget({ ...base, choice: null, remembered })).toEqual({
      kind: "new",
      projectId: "p2",
    });
  });

  it("falls back to the first project when the remembered one is gone", () => {
    const remembered = {
      [environmentId]: { kind: "new", projectId: ProjectId.make("gone") },
    } as const;
    expect(rowRunTarget({ ...base, choice: null, remembered })).toEqual({
      kind: "new",
      projectId: "p1",
    });
  });

  it("prefers what was picked, and is null without any project or session", () => {
    const choice = { kind: "thread", threadId: ThreadId.make("t1") } as const;
    expect(rowRunTarget({ ...base, choice, remembered: undefined })).toEqual(choice);
    expect(rowRunTarget({ ...base, projects: [], choice: null, remembered: undefined })).toBeNull();
  });
});

describe("buildRowRunInput", () => {
  const target = { kind: "new", projectId: ProjectId.make("p1") } as const;

  it("names the row, the button and the target, from mobile", () => {
    expect(buildRowRunInput({ ...ids, requestId: "click-1", target })).toEqual({
      ...ids,
      requestId: "click-1",
      target: { kind: "new", projectId: "p1" },
      creationSource: "mobile",
    });
  });

  it("keeps the request id across a retry, even when another session is picked", () => {
    const first = buildRowRunInput({ ...ids, requestId: "click-1", target });
    const retry = buildRowRunInput({
      ...ids,
      requestId: "click-1",
      target: { kind: "thread", threadId: ThreadId.make("t1") },
    });
    expect(retry?.requestId).toBe(first?.requestId);
  });

  it("builds nothing without a target or a request id", () => {
    expect(buildRowRunInput({ ...ids, requestId: "click-1", target: null })).toBeNull();
    expect(buildRowRunInput({ ...ids, requestId: "", target })).toBeNull();
  });
});
