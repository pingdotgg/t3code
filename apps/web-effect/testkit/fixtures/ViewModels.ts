import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

import { ShellState, ThreadDetail } from "../../src/model.ts";

// The app's view models for one machine, "local": a project, its thread and that thread's
// timeline, written as the wire carries them so decoding brands their ids.
const decode = Schema.decodeSync;

/** The page's own machine, as PlayApp names its primary. */
export const LOCAL_ENVIRONMENT_ID = decode(EnvironmentId)("local");

export const SHELL_STATE: ShellState = decode(ShellState)({
  projects: [
    {
      id: "proj-1",
      environmentId: LOCAL_ENVIRONMENT_ID,
      title: "codething-mvp",
      workspaceRoot: "/workspace/codething-mvp",
      defaultProvider: "devReplay",
      defaultModel: "showcase",
    },
  ],
  threads: [
    {
      id: "thread-1",
      environmentId: LOCAL_ENVIRONMENT_ID,
      projectId: "proj-1",
      title: "Try Effect UI",
      status: "idle",
      provider: "devReplay",
      model: "showcase",
      interactionMode: "default",
      runtimeMode: "full-access",
      branch: "main",
      updatedAt: "2026-11-25T22:00:00.000Z",
      latestMessagePreview: "Ready to build with Effect UI.",
      hasPendingApproval: false,
      lastError: null,
    },
  ],
});

export const THREAD_DETAILS: Readonly<Record<string, ThreadDetail>> = {
  "thread-1": decode(ThreadDetail)({
    threadId: "thread-1",
    title: "Try Effect UI",
    status: "idle",
    provider: "devReplay",
    model: "showcase",
    interactionMode: "default",
    runtimeMode: "full-access",
    branch: "main",
    items: [
      {
        _tag: "UserMessage",
        id: "m-1",
        text: "How does Effect UI feel?",
        createdAt: "2026-11-25T22:00:00.000Z",
      },
      {
        _tag: "AssistantMessage",
        id: "m-2",
        text: "Every component is its own **Elm Architecture** program backed by Effect Layers.",
        streaming: false,
        createdAt: "2026-11-25T22:00:01.000Z",
      },
    ],
  }),
};
