import { EnvironmentId, PipelineId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { describe, expect, it } from "vite-plus/test";
import type { ComposerThreadDraftState } from "../../composerDraftStore";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import {
  activeDraftPipelineId,
  composerDraftContentChanged,
  commandIdForPipelineSend,
  multipleModelSendBlock,
  PIPELINE_TEXT_ONLY_HINT,
  pipelineSendBlock,
  pipelineSendRetryKey,
} from "./composerSend.logic";

const local = EnvironmentId.make("local");
const localThread = threadContextRecord(scopeThreadRef(local, ThreadId.make("a")), "Local");

it("detects draft edits during upload preparation without treating upload metadata as an edit", () => {
  const image = {
    type: "image" as const,
    id: "image",
    name: "a.png",
    mimeType: "image/png",
    sizeBytes: 1,
    previewUrl: "blob:image",
    file: new File(["before"], "a.png", { type: "image/png" }),
  };
  const draft: ComposerThreadDraftState = {
    prompt: "before",
    images: [image],
    files: [
      {
        type: "file",
        id: "file",
        name: "a.pdf",
        mimeType: "application/pdf",
        sizeBytes: 1,
        file: null,
      },
    ],
    nonPersistedImageIds: [],
    persistedAttachments: [],
    terminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    threadContexts: [],
    environmentContexts: [],
    replyTo: null,
    modelSelectionByProvider: {},
    activeProvider: null,
    runtimeMode: null,
    interactionMode: null,
  };
  expect(
    composerDraftContentChanged(draft, {
      ...draft,
      files: [{ ...draft.files[0]!, uploadedAttachmentId: "upload", uploadEnvironmentId: local }],
    }),
  ).toBe(false);
  expect(composerDraftContentChanged(draft, { ...draft, prompt: "after" })).toBe(true);
  expect(composerDraftContentChanged(draft, { ...draft, files: [] })).toBe(true);
  expect(composerDraftContentChanged(draft, { ...draft, threadContexts: [localThread] })).toBe(
    true,
  );
  expect(composerDraftContentChanged(draft, { ...draft, images: [{ ...image }] })).toBe(false);
  expect(
    composerDraftContentChanged(draft, {
      ...draft,
      images: [{ ...image, file: new File(["after"], "a.png", { type: "image/png" }) }],
    }),
  ).toBe(true);
});

describe("multipleModelSendBlock", () => {
  const ready = {
    selectionCount: 2,
    serverSupportsWorktreeBootstrap: true,
    isLocalDraftThread: true,
    isGitRepo: true,
    branch: "main",
  };

  it("lets a new Git draft with a branch and models start", () => {
    expect(multipleModelSendBlock(ready)).toBeNull();
  });

  it("asks for a server update before checking the draft", () => {
    expect(
      multipleModelSendBlock({
        ...ready,
        serverSupportsWorktreeBootstrap: false,
        isGitRepo: false,
      }),
    ).toBe("server-outdated");
  });

  it.each([
    { isLocalDraftThread: false },
    { isGitRepo: false },
    { branch: null },
    { selectionCount: 0 },
  ])("needs a new Git thread with a branch and models (%o)", (override) => {
    expect(multipleModelSendBlock({ ...ready, ...override })).toBe("needs-new-git-thread");
  });
});

describe("activeDraftPipelineId", () => {
  const pipelineId = PipelineId.make("pipeline-1");
  const remote = EnvironmentId.make("remote");
  it("applies only in the environment it was chosen in", () => {
    expect(activeDraftPipelineId({ environmentId: local, pipelineId }, local)).toBe(pipelineId);
    expect(activeDraftPipelineId({ environmentId: local, pipelineId }, remote)).toBeNull();
    expect(activeDraftPipelineId(null, local)).toBeNull();
  });
});

describe("pipelineSendBlock", () => {
  it("allows text only", () => {
    expect(pipelineSendBlock({ attachmentCount: 0, hasContext: false })).toBeNull();
    expect(pipelineSendBlock({ attachmentCount: 1, hasContext: false })).toBe(
      PIPELINE_TEXT_ONLY_HINT,
    );
    expect(pipelineSendBlock({ attachmentCount: 0, hasContext: true })).toBe(
      PIPELINE_TEXT_ONLY_HINT,
    );
  });
});

describe("commandIdForPipelineSend", () => {
  const key = (text: string) =>
    pipelineSendRetryKey({
      routeKey: "r",
      pipelineId: "p",
      projectId: "proj",
      workspaceStrategy: { type: "root" },
      text,
    });
  it("reuses the id for the same attempt and mints a new one when the text changes", () => {
    const commands = new Map<string, string>();
    let next = 0;
    const make = () => `cmd-${(next += 1)}`;
    expect(commandIdForPipelineSend(commands, key("a"), make)).toBe("cmd-1");
    expect(commandIdForPipelineSend(commands, key("a"), make)).toBe("cmd-1");
    expect(commandIdForPipelineSend(commands, key("b"), make)).toBe("cmd-2");
  });
});
