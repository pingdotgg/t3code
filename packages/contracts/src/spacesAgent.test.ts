import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  SpaceActor,
  SpaceAgentAskInput,
  SpaceBlocksAppendInput,
  SpacePageRevisionsResult,
  SpacePageSessionsInput,
} from "./spaces.ts";

const decodes = (schema: Schema.Top, value: unknown) =>
  Schema.decodeUnknownExit(schema as Schema.Codec<unknown, unknown>)(value)._tag === "Success";

const ask = {
  environmentId: "env-1",
  requestId: "req-1",
  pageId: "page-1",
  prompt: "Tighten this up",
  mode: "edit",
  target: { kind: "new", projectId: "project-1" },
  creationSource: "web",
};

describe("space agent contracts", () => {
  it("decodes user and agent actors and refuses an oversized label", () => {
    expect(decodes(SpaceActor, { kind: "user" })).toBe(true);
    expect(decodes(SpaceActor, { kind: "agent", threadId: "thread-1" })).toBe(true);
    expect(decodes(SpaceActor, { kind: "agent", label: "Cursor" })).toBe(true);
    expect(decodes(SpaceActor, { kind: "agent", label: "x".repeat(65) })).toBe(false);
  });

  it("decodes a revisions result with and without an actor", () => {
    const entry = {
      revision: 3,
      createdAt: "2026-01-01T00:00:00.000Z",
      blockIds: ["b1"],
      blockCount: 1,
    };
    expect(
      decodes(SpacePageRevisionsResult, {
        pageId: "page-1",
        revision: 3,
        entries: [
          { ...entry, actor: null },
          { ...entry, revision: 2, actor: { kind: "user" } },
        ],
      }),
    ).toBe(true);
    expect(
      decodes(SpacePageRevisionsResult, { pageId: "page-1", revision: 3, entries: [entry] }),
    ).toBe(false);
  });

  it("decodes both session input forms", () => {
    expect(decodes(SpacePageSessionsInput, { environmentId: "env-1", pageId: "page-1" })).toBe(
      true,
    );
    expect(decodes(SpacePageSessionsInput, { environmentId: "env-1", threadId: "thread-1" })).toBe(
      true,
    );
    expect(decodes(SpacePageSessionsInput, { environmentId: "env-1" })).toBe(false);
  });

  it("accepts a prompt-only ask and an action-only ask", () => {
    expect(decodes(SpaceAgentAskInput, ask)).toBe(true);
    expect(decodes(SpaceAgentAskInput, { ...ask, prompt: "", action: "shorten" })).toBe(true);
  });

  it("refuses an ask with no prompt and no action", () => {
    expect(decodes(SpaceAgentAskInput, { ...ask, prompt: "  " })).toBe(false);
  });

  it("requires a language exactly when translating", () => {
    expect(decodes(SpaceAgentAskInput, { ...ask, action: "translate" })).toBe(false);
    expect(decodes(SpaceAgentAskInput, { ...ask, action: "translate", language: "French" })).toBe(
      true,
    );
    expect(decodes(SpaceAgentAskInput, { ...ask, action: "improve", language: "French" })).toBe(
      false,
    );
  });

  it("allows a draft only for a whole page in edit mode", () => {
    const draft = { ...ask, action: "draft" };
    expect(decodes(SpaceAgentAskInput, draft)).toBe(true);
    expect(decodes(SpaceAgentAskInput, { ...draft, blockId: "b1" })).toBe(false);
    expect(decodes(SpaceAgentAskInput, { ...draft, mode: "message" })).toBe(false);
  });

  it("bounds appended blocks to 1..100", () => {
    const block = {
      id: "b1",
      parentId: null,
      order: "a",
      version: 1,
      type: "paragraph",
      content: { runs: [{ text: "hi" }] },
    };
    const append = {
      environmentId: "env-1",
      mutationId: "mutation-1",
      receiptEpoch: "epoch-1",
      pageId: "page-1",
    };
    expect(decodes(SpaceBlocksAppendInput, { ...append, blocks: [block] })).toBe(true);
    expect(decodes(SpaceBlocksAppendInput, { ...append, blocks: [] })).toBe(false);
    expect(
      decodes(SpaceBlocksAppendInput, {
        ...append,
        blocks: Array.from({ length: 101 }, () => ({ ...block })),
      }),
    ).toBe(false);
  });
});
