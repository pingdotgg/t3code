import { ProjectId, RunId, ThreadId } from "@t2code/contracts/baseSchemas";
import {
  SpaceDataSourceId,
  SpaceDatabaseError,
  SpaceNotFoundError,
  SpacePageId,
  SpacePropertyId,
  SpaceValidationError,
  type SpaceDatabaseProperty,
  type SpaceRowAgentRun,
} from "@t2code/contracts/spaces";
import { describe, expect, it } from "vite-plus/test";

import {
  spaceAgentButtonConfig,
  spaceAgentButtonLabel,
  spaceRowAgentRunKey,
  spaceRowAgentRunMap,
  spaceRowRunErrorMessage,
} from "./rowAgent.ts";

const page = SpacePageId.make("row");
const property = SpacePropertyId.make("button");
const run = (createdAt: string, thread: string, pageId = page): SpaceRowAgentRun => ({
  pageId,
  propertyId: property,
  projectId: ProjectId.make("project"),
  threadId: ThreadId.make(thread),
  runId: RunId.make(`run-${thread}`),
  createdAt,
});
const button = (type: string, config: unknown): SpaceDatabaseProperty => ({
  id: property,
  name: "Go",
  type,
  config: config as SpaceDatabaseProperty["config"],
  position: 1,
});

describe("spaceRowAgentRunMap", () => {
  it("keeps the newest run per row and button", () => {
    const other = SpacePageId.make("other");
    const map = spaceRowAgentRunMap({
      dataSourceId: SpaceDataSourceId.make("source"),
      items: [
        run("2026-12-02T00:00:00.000Z", "new"),
        run("2026-12-01T00:00:00.000Z", "old"),
        run("2026-12-01T00:00:00.000Z", "elsewhere", other),
      ],
    });
    expect(map.size).toBe(2);
    expect(map.get(spaceRowAgentRunKey(page, property))?.threadId).toBe("new");
    expect(map.get(spaceRowAgentRunKey(other, property))?.threadId).toBe("elsewhere");
    expect(map.get(spaceRowAgentRunKey(page, SpacePropertyId.make("none")))).toBeUndefined();
  });

  it("prefers the newer run even when listed last", () => {
    const map = spaceRowAgentRunMap({
      dataSourceId: SpaceDataSourceId.make("source"),
      items: [run("2026-12-01T00:00:00.000Z", "old"), run("2026-12-02T00:00:00.000Z", "new")],
    });
    expect(map.get(spaceRowAgentRunKey(page, property))?.threadId).toBe("new");
  });
});

describe("spaceAgentButtonConfig", () => {
  it("decodes a valid config", () => {
    expect(spaceAgentButtonConfig(button("agent_button", { prompt: "Do it" }))).toEqual({
      prompt: "Do it",
      label: null,
    });
    expect(
      spaceAgentButtonConfig(button("agent_button", { prompt: "", label: "Summarize" })),
    ).toEqual({ prompt: "", label: "Summarize" });
  });

  it("is null for another type or a bad config", () => {
    expect(spaceAgentButtonConfig(button("text", {}))).toBeNull();
    expect(spaceAgentButtonConfig(button("agent_button", {}))).toBeNull();
    expect(spaceAgentButtonConfig(button("agent_button", { prompt: "x", extra: 1 }))).toBeNull();
    expect(spaceAgentButtonConfig(button("agent_button", { prompt: "x", label: "" }))).toBeNull();
    expect(spaceAgentButtonConfig(button("agent_button", { prompt: 3 }))).toBeNull();
    expect(spaceAgentButtonConfig(button("agent_button", null))).toBeNull();
  });
});

describe("spaceAgentButtonLabel", () => {
  it("uses the label or falls back", () => {
    expect(spaceAgentButtonLabel({ label: "Summarize" })).toBe("Summarize");
    expect(spaceAgentButtonLabel({ label: null })).toBe("Run agent");
    expect(spaceAgentButtonLabel(null)).toBe("Run agent");
  });
});

describe("spaceRowRunErrorMessage", () => {
  it("names the row run cases and falls back to the ask copy", () => {
    expect(
      spaceRowRunErrorMessage(new SpaceDatabaseError({ reason: "invalid_property_config" })),
    ).toBe("This button changed or has no prompt. Check its settings.");
    expect(spaceRowRunErrorMessage(new SpaceDatabaseError({ reason: "not_a_row" }))).toBe(
      "This row can't run agents.",
    );
    expect(spaceRowRunErrorMessage(new SpaceValidationError({ reason: "trashed" }))).toBe(
      "This row is in the trash.",
    );
    expect(spaceRowRunErrorMessage(new SpaceNotFoundError({ entity: "page", id: "p" }))).toBe(
      "This page or block no longer exists.",
    );
    expect(spaceRowRunErrorMessage(new Error("x"))).toBe(
      "Couldn't send this to the session. Try again.",
    );
  });
});
