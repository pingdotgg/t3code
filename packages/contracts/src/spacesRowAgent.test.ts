import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { SpaceRowAgentRunInput, SpaceRowAgentRunsResult } from "./spaces.ts";

const decodes = (schema: Schema.Top, value: unknown) =>
  Schema.decodeUnknownExit(schema as Schema.Codec<unknown, unknown>)(value)._tag === "Success";

const run = {
  environmentId: "env-1",
  requestId: "req-1",
  dataSourceId: "ds-1",
  pageId: "page-1",
  propertyId: "prop-1",
  creationSource: "web",
};

describe("space row agent contracts", () => {
  it("decodes both run targets and refuses an unknown one", () => {
    expect(
      decodes(SpaceRowAgentRunInput, { ...run, target: { kind: "thread", threadId: "thread-1" } }),
    ).toBe(true);
    expect(
      decodes(SpaceRowAgentRunInput, { ...run, target: { kind: "new", projectId: "project-1" } }),
    ).toBe(true);
    expect(decodes(SpaceRowAgentRunInput, { ...run, target: { kind: "other" } })).toBe(false);
    expect(
      decodes(SpaceRowAgentRunInput, {
        ...run,
        creationSource: "desktop",
        target: { kind: "new", projectId: "project-1" },
      }),
    ).toBe(false);
  });

  it("caps the listed runs", () => {
    const item = (index: number) => ({
      pageId: `page-${index}`,
      propertyId: "prop-1",
      projectId: "project-1",
      threadId: "thread-1",
      runId: "run-1",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const result = (count: number) => ({
      dataSourceId: "ds-1",
      items: Array.from({ length: count }, (_, index) => item(index)),
    });
    expect(decodes(SpaceRowAgentRunsResult, result(200))).toBe(true);
    expect(decodes(SpaceRowAgentRunsResult, result(201))).toBe(false);
  });
});
