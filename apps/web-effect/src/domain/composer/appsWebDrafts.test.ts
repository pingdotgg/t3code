import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import {
  formatComposerContextReference,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";

import { convertAppsWebComposerDrafts, convertAppsWebPromptStash } from "./appsWebDrafts.ts";
import {
  appsWebComposerDrafts,
  appsWebPromptStash,
  environmentId,
  imageChip,
  imageDataUrl,
  lostFileChip,
  mentionedMachine,
  reviewComment,
  stashedTerminalRecord,
  terminalContext,
} from "../../../testkit/fixtures/AppsWebDrafts.ts";
import { terminalContextRecord } from "../../components/terminal/terminalContext.ts";

const threadComposerKey = `${environmentId}\u0000thread-1`;

it("carries apps/web's unsent drafts, draft sessions and composer picks over", () => {
  const imported = convertAppsWebComposerDrafts(JSON.stringify(appsWebComposerDrafts));
  const uploadedChip = formatComposerContextReference({
    kind: "file",
    contextId: toKindScopedComposerContextId("file", "att-file-1"),
    label: "notes.md",
  });

  assert.deepStrictEqual(imported.drafts, [
    [
      threadComposerKey,
      {
        // The uploaded file's chip names its upload, as this app's attachments do.
        text: `Look at ${imageChip} and ${uploadedChip} ${lostFileChip}`,
        attachments: [
          {
            type: "file",
            id: "att-file-1",
            name: "notes.md",
            mimeType: "text/markdown",
            sizeBytes: 12,
            environmentId,
          },
        ],
        files: [
          {
            id: "img-1",
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: 4,
            replaces: [toKindScopedComposerContextId("image", "img-1")],
            dataUrl: imageDataUrl,
          },
          {
            id: "file-2",
            name: "big.zip",
            mimeType: "application/zip",
            sizeBytes: 9000,
            replaces: [toKindScopedComposerContextId("file", "file-2")],
          },
        ],
      },
    ],
    ["draft:draft-1", { text: "a new thread", attachments: [] }],
  ]);
  assert.deepStrictEqual(imported.sessions, [
    [
      "draft-1",
      {
        environmentId,
        projectId: "project-1",
        scratch: false,
        pickedModel: { provider: ProviderInstanceId.make("claudeAgent"), model: "claude-opus-4-6" },
        extraModels: [],
        interactionMode: "plan",
        runtimeMode: "full-access",
        envMode: "worktree",
        selectedBranch: "feature/x",
        startFromOrigin: true,
        worktreePath: null,
        worktreeRepositories: null,
        environmentSelection: null,
        loadBalancedEnvironmentId: null,
        threadId: "thread-draft-1",
      },
    ],
  ]);
  assert.deepStrictEqual(imported.reviewComments, [[threadComposerKey, [reviewComment]]]);
  assert.deepStrictEqual(imported.contexts, [
    [
      threadComposerKey,
      {
        annotations: [
          terminalContextRecord({ ...terminalContext, text: terminalContext.text }),
          mentionedMachine,
        ],
        threadMentions: [
          { threadId: ThreadId.make("thread-9"), title: "Fix the build", environmentId },
        ],
        replyTo: null,
      },
    ],
  ]);
  assert.deepStrictEqual(imported.runtimeModes, { [threadComposerKey]: "approval-required" });
  // The thread's explicit model pick and interaction mode wait in its draft, as in apps/web.
  assert.deepStrictEqual(imported.picks, {
    [threadComposerKey]: {
      model: {
        provider: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "low" }],
      },
      interactionMode: "plan",
    },
    // Seeded, so it applies only if the thread turns out not to have started.
    [`${environmentId}\u0000thread-2`]: {
      model: {
        provider: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
        seeded: true,
      },
    },
  });
  assert.deepStrictEqual(imported.stickyModel, {
    provider: ProviderInstanceId.make("codex"),
    model: "gpt-5.5",
  });
  assert.deepStrictEqual(imported.stickyOptions, {
    "codex::gpt-5.5": [{ id: "reasoningEffort", value: "xhigh" }],
  });
});

it("gives an image apps/web shows without a chip one, so it can be restored", () => {
  const imported = convertAppsWebComposerDrafts(
    JSON.stringify({
      version: 9,
      state: {
        draftsByThreadKey: {
          [`${environmentId}:thread-1`]: {
            prompt: "",
            attachments: [
              { id: "img-1", name: "shot.png", mimeType: "image/png", sizeBytes: 4, dataUrl: "x" },
            ],
          },
        },
        draftThreadsByThreadKey: {},
        logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      },
    }),
  );
  assert.strictEqual(imported.drafts[0]?.[1].text, `${imageChip} `);
});

it("reads nothing from storage that isn't apps/web's drafts", () => {
  for (const raw of ["", "not json", "null", '{"state":7}', '{"state":{"draftsByThreadKey":3}}']) {
    assert.deepStrictEqual(convertAppsWebComposerDrafts(raw), {
      drafts: [],
      contexts: [],
      sessions: [],
      reviewComments: [],
      runtimeModes: {},
      picks: {},
      stickyModel: null,
      stickyOptions: {},
    });
  }
});

it("carries apps/web's stashed prompts over with their images and uploads", () => {
  const entries = convertAppsWebPromptStash(JSON.stringify(appsWebPromptStash));
  assert.deepStrictEqual(entries, [
    {
      id: "stash-1",
      createdAt: "2026-12-01T10:00:00.000Z",
      // An upload without a chip shows as a tile in both apps.
      text: `Stashed ${imageChip}`,
      attachments: [
        {
          type: "file",
          id: "att-file-1",
          name: "notes.md",
          mimeType: "text/markdown",
          sizeBytes: 12,
          environmentId,
        },
      ],
      files: [
        {
          id: "img-1",
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 4,
          replaces: [toKindScopedComposerContextId("image", "img-1")],
          dataUrl: imageDataUrl,
        },
      ],
      context: {
        annotations: [stashedTerminalRecord, mentionedMachine],
        threadMentions: [
          { threadId: ThreadId.make("thread-9"), title: "Fix the build", environmentId },
        ],
        replyTo: null,
      },
    },
    { id: "stash-2", createdAt: "2026-12-01T09:00:00.000Z", text: "older", attachments: [] },
  ]);
  assert.deepStrictEqual(convertAppsWebPromptStash("{"), []);
});
