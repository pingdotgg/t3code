import {
  scopedProjectKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ComposerThreadDraftState, DraftThreadState } from "../composerDraftStore";
import { populatedDraftIds } from "./planaDrafts";

const ENV_ID = EnvironmentId.make("env-1");
const PROP_A = ProjectId.make("prop-a");
const PROP_B = ProjectId.make("prop-b");

function session(
  projectId: ProjectId,
  createdAt: string,
  overrides: Partial<DraftThreadState> = {},
): DraftThreadState {
  return {
    threadId: ThreadId.make(`thread-${createdAt}`),
    environmentId: ENV_ID,
    projectId,
    logicalProjectKey: projectId,
    createdAt,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    envMode: "local",
    startFromOrigin: false,
    ...overrides,
  };
}

function draft(prompt: string): ComposerThreadDraftState {
  return {
    prompt,
    images: [],
    files: [],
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
}

describe("populatedDraftIds", () => {
  it("lists every unsent draft with content in the given projects, newest first", () => {
    const state = {
      draftThreadsByThreadKey: {
        older: session(PROP_A, "2026-01-01T00:00:00.000Z"),
        newer: session(PROP_A, "2026-01-02T00:00:00.000Z"),
        empty: session(PROP_A, "2026-01-03T00:00:00.000Z"),
        sent: session(PROP_A, "2026-01-04T00:00:00.000Z", {
          promotedTo: scopeThreadRef(ENV_ID, ThreadId.make("t-sent")),
        }),
        otherProject: session(PROP_B, "2026-01-05T00:00:00.000Z"),
      },
      draftsByThreadKey: {
        older: draft("first"),
        newer: draft("second"),
        empty: draft("   "),
        sent: draft("sent"),
        otherProject: draft("elsewhere"),
      },
    };

    expect(
      populatedDraftIds(state, new Set([scopedProjectKey(scopeProjectRef(ENV_ID, PROP_A))])),
    ).toEqual(["newer", "older"]);
  });
});
