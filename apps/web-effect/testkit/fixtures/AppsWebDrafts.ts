import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { terminalContextRecord } from "../../src/components/terminal/terminalContext.ts";
import {
  environmentContextRecord,
  formatComposerContextReference,
  threadContextRecord,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";

import { LOCAL_ENVIRONMENT_ID as memoryEnvironmentId } from "./ViewModels.ts";

export const APPS_WEB_DRAFTS_KEY = "t3code:composer-drafts:v1";
export const APPS_WEB_STASH_KEY = "t3code:prompt-stash:v2";

export const environmentId = memoryEnvironmentId;
export const imageDataUrl = "data:image/png;base64,iVBORw==";
export const imageChip = formatComposerContextReference({
  kind: "image",
  contextId: toKindScopedComposerContextId("image", "img-1"),
  label: "shot.png",
});
const uploadedFileChip = formatComposerContextReference({
  kind: "file",
  contextId: toKindScopedComposerContextId("file", "file-1"),
  label: "notes.md",
});
export const lostFileChip = formatComposerContextReference({
  kind: "file",
  contextId: toKindScopedComposerContextId("file", "file-2"),
  label: "big.zip",
});

export const terminalContext = {
  id: "term-ctx-1",
  threadId: "thread-1",
  createdAt: "2026-12-01T00:00:00.000Z",
  terminalId: "terminal-1",
  terminalLabel: "Terminal 1",
  lineStart: 3,
  lineEnd: 4,
  text: "npm test\nok",
};

const mentionedThread = threadContextRecord(
  { environmentId, threadId: ThreadId.make("thread-9") },
  "Fix the build",
);

/** A machine the draft mentions, as apps/web's environmentContextRecord builds it. */
export const mentionedMachine = environmentContextRecord(
  EnvironmentId.make("env-laptop"),
  "Laptop",
);

/** A terminal excerpt as apps/web's stash keeps it: the record it sends. */
export const stashedTerminalRecord = terminalContextRecord(terminalContext);

export const reviewComment = {
  id: "review-1",
  sectionId: "turn-1",
  sectionTitle: "Turn 1",
  filePath: "src/app.ts",
  startIndex: 3,
  endIndex: 4,
  rangeLabel: "Lines 3-4",
  text: "Rename this",
  diff: "+const a = 1;",
  fenceLanguage: "ts",
};

/** What apps/web's composerDraftStore writes (persist version 9), as its partialize builds it. */
export const appsWebComposerDrafts = {
  version: 9,
  state: {
    draftsByThreadKey: {
      [`${environmentId}:thread-1`]: {
        prompt: `Look at ${imageChip} and ${uploadedFileChip} ${lostFileChip}`,
        attachments: [
          {
            id: "img-1",
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: 4,
            dataUrl: imageDataUrl,
          },
        ],
        files: [
          {
            id: "file-1",
            name: "notes.md",
            mimeType: "text/markdown",
            sizeBytes: 12,
            attachmentId: "att-file-1",
            environmentId,
          },
          { id: "file-2", name: "big.zip", mimeType: "application/zip", sizeBytes: 9000 },
        ],
        reviewComments: [reviewComment],
        terminalContexts: [terminalContext],
        threadContexts: [mentionedThread],
        environmentContexts: [mentionedMachine],
        modelSelectionByProvider: {
          codex: {
            instanceId: "codex",
            model: "gpt-5.4",
            options: [{ id: "reasoningEffort", value: "low" }],
          },
        },
        activeProvider: "codex",
        modelSelectionExplicit: true,
        runtimeMode: "approval-required",
        interactionMode: "plan",
      },
      // A pick apps/web seeded from the sticky model, not one the user made.
      [`${environmentId}:thread-2`]: {
        prompt: "",
        attachments: [],
        modelSelectionByProvider: {
          claudeAgent: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
        },
        activeProvider: "claudeAgent",
      },
      "draft-1": {
        prompt: "a new thread",
        attachments: [],
        modelSelectionByProvider: {
          claudeAgent: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
        },
        activeProvider: "claudeAgent",
        modelSelectionExplicit: true,
        interactionMode: "plan",
      },
      "draft-sent": { prompt: "already sent", attachments: [] },
      [`queued-edit:${environmentId}:thread-1:run-1`]: { prompt: "edit", attachments: [] },
      junk: { prompt: 42 },
    },
    draftThreadsByThreadKey: {
      "draft-1": {
        threadId: "thread-draft-1",
        environmentId,
        projectId: "project-1",
        logicalProjectKey: `${environmentId}:project-1`,
        createdAt: "2026-12-01T00:00:00.000Z",
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "feature/x",
        worktreePath: null,
        envMode: "worktree",
        startFromOrigin: true,
        promotedTo: null,
      },
      "draft-sent": {
        threadId: "thread-sent",
        environmentId,
        projectId: "project-1",
        createdAt: "2026-12-01T00:00:00.000Z",
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        envMode: "local",
        startFromOrigin: false,
        promotedTo: { environmentId, threadId: "thread-sent" },
      },
    },
    logicalProjectDraftThreadKeyByLogicalProjectKey: { [`${environmentId}:project-1`]: "draft-1" },
    stickyModelSelectionByProvider: { codex: { instanceId: "codex", model: "gpt-5.5" } },
    stickyActiveProvider: "codex",
    stickyOptionsByModelByProvider: {
      codex: { "gpt-5.5": [{ id: "reasoningEffort", value: "xhigh" }] },
    },
  },
};

/** What apps/web's promptStashStore writes (version 2), as its stashEntry builds an entry. */
export const appsWebPromptStash = {
  version: 2,
  state: {
    entries: [
      {
        id: "stash-1",
        createdAt: "2026-12-01T10:00:00.000Z",
        prompt: `Stashed ${imageChip}`,
        attachments: [
          {
            id: "img-1",
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: 4,
            dataUrl: imageDataUrl,
          },
        ],
        files: [
          {
            id: "file-1",
            name: "notes.md",
            mimeType: "text/markdown",
            sizeBytes: 12,
            attachmentId: "att-file-1",
            environmentId,
          },
        ],
        droppedImageNames: [],
        records: [mentionedThread, stashedTerminalRecord, mentionedMachine],
      },
      {
        id: "stash-2",
        createdAt: "2026-12-01T09:00:00.000Z",
        prompt: "older",
        attachments: [],
        droppedImageNames: [],
      },
      { id: 3, prompt: "junk" },
    ],
  },
};

/** Browser storage over a Map, as `window.localStorage`. */
export const memoryStorage = (entries: Record<string, string> = {}) => {
  const values = new Map(Object.entries(entries));
  const storage: Storage = {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => void values.delete(key),
    setItem: (key, value) => void values.set(key, value),
  };
  return { storage, values };
};

/** The prefix of apps/web's storage entry for one draft picture, which the draft names. */
export const APPS_WEB_DRAFT_IMAGE_PREFIX = "t3code:composer-draft-image:v1:";

/** A saved draft entry with each picture read from the entry it names, as apps/web reads it. */
export const withSavedPictures = (
  local: Readonly<Record<string, string>> | undefined,
  entry: unknown,
): unknown => {
  if (typeof entry !== "object" || entry === null || !("attachments" in entry)) return entry;
  const attachments = entry.attachments;
  if (!Array.isArray(attachments)) return entry;
  return {
    ...entry,
    attachments: attachments.map((attachment: { readonly dataUrl?: unknown }) =>
      typeof attachment.dataUrl === "string" &&
      attachment.dataUrl.startsWith(APPS_WEB_DRAFT_IMAGE_PREFIX)
        ? { ...attachment, dataUrl: local?.[attachment.dataUrl] ?? null }
        : attachment,
    ),
  };
};
