import { EnvironmentId, ProjectId, ThreadId } from "@t2code/contracts/baseSchemas";
import { SpaceBlockId, SpacePageId } from "@t2code/contracts/spaces";
import { expect, it } from "vite-plus/test";

import { askAvailability, buildAskInput, markdownActionState } from "./agentActions";

const base = {
  environmentId: EnvironmentId.make("env-a"),
  pageId: SpacePageId.make("page-a"),
  requestId: "request-1",
  prompt: "",
  mode: "edit",
  target: { kind: "thread", threadId: ThreadId.make("thread-a") },
} as const;

it("builds the ask for the page or the focused block", () => {
  expect(buildAskInput({ ...base, prompt: "  Tighten this  " })).toEqual({
    environmentId: base.environmentId,
    requestId: "request-1",
    pageId: base.pageId,
    prompt: "Tighten this",
    mode: "edit",
    target: { kind: "thread", threadId: "thread-a" },
    creationSource: "mobile",
  });
  expect(
    buildAskInput({
      ...base,
      blockId: SpaceBlockId.make("block-a"),
      action: "shorten",
      mode: "message",
      target: { kind: "new", projectId: ProjectId.make("project-a") },
    }),
  ).toMatchObject({
    blockId: "block-a",
    action: "shorten",
    prompt: "",
    mode: "message",
    target: { kind: "new", projectId: "project-a" },
  });
});

it("refuses an incomplete or invalid ask", () => {
  expect(buildAskInput(base)).toBeNull();
  expect(buildAskInput({ ...base, prompt: "x", target: null })).toBeNull();
  expect(buildAskInput({ ...base, prompt: "x", requestId: "" })).toBeNull();
  expect(buildAskInput({ ...base, prompt: "x".repeat(2001) })).toBeNull();
  expect(buildAskInput({ ...base, action: "translate" })).toBeNull();
  expect(buildAskInput({ ...base, action: "translate", language: "  " })).toBeNull();
});

it("sends a language only with translate", () => {
  expect(buildAskInput({ ...base, action: "translate", language: " German " })).toMatchObject({
    action: "translate",
    language: "German",
  });
  const improve = buildAskInput({ ...base, action: "improve", language: "German" });
  expect(improve).not.toBeNull();
  expect(improve).not.toHaveProperty("language");
});

it("asks only when the server and grant allow it and the draft is saved", () => {
  const ready = { agentAsk: true, canOperate: true, dirty: false, pending: false };
  expect(askAvailability(ready)).toBe("ready");
  expect(askAvailability({ ...ready, agentAsk: false })).toBe("unsupported");
  expect(askAvailability({ ...ready, canOperate: false })).toBe("forbidden");
  expect(askAvailability({ ...ready, dirty: true })).toBe("save_first");
  expect(askAvailability({ ...ready, pending: true })).toBe("save_first");
});

it("gates Markdown actions on flags, permission and draft state", () => {
  const open = {
    appendBlocks: true,
    writable: true,
    canOperate: true,
    dirty: false,
    pending: false,
    focused: false,
    trashed: false,
    busy: false,
  };
  expect(markdownActionState(open)).toEqual({ copy: true, share: true, paste: true });
  expect(markdownActionState({ ...open, appendBlocks: false })).toEqual({
    copy: true,
    share: true,
    paste: false,
  });
  expect(markdownActionState({ ...open, canOperate: false }).paste).toBe(false);
  expect(markdownActionState({ ...open, writable: false }).paste).toBe(false);
  expect(markdownActionState({ ...open, focused: true }).paste).toBe(false);
  expect(markdownActionState({ ...open, trashed: true })).toMatchObject({
    copy: true,
    paste: false,
  });
  expect(markdownActionState({ ...open, dirty: true })).toEqual({
    copy: false,
    share: false,
    paste: false,
  });
  expect(markdownActionState({ ...open, pending: true }).copy).toBe(false);
  expect(markdownActionState({ ...open, busy: true })).toEqual({
    copy: false,
    share: false,
    paste: false,
  });
});
