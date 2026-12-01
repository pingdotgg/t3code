import { EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import {
  DEV_REPLAY_PROVIDER,
  type ProviderModelOption,
  ServerSummary,
  ShellState,
  ThreadDetail,
} from "../model.ts";

// Fixtures are written as the wire carries them; decoding brands their ids.
const decode = Schema.decodeSync;

/** The primary environment of the memory layers. */
export const memoryEnvironmentId = decode(EnvironmentId)("local");

/** Seeds for `makeT3ServerMemoryLayer` when a test passes none. */
export const memoryShell: ShellState = decode(ShellState)({
  projects: [
    {
      id: "proj-1",
      environmentId: memoryEnvironmentId,
      title: "codething-mvp",
      workspaceRoot: "/workspace/codething-mvp",
      defaultProvider: "devReplay",
      defaultModel: "showcase",
    },
  ],
  threads: [
    {
      id: "thread-1",
      environmentId: memoryEnvironmentId,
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

export const memoryModels: ReadonlyArray<ProviderModelOption> = [
  {
    provider: DEV_REPLAY_PROVIDER,
    providerLabel: "Replay (dev)",
    model: "showcase",
    modelLabel: "Showcase",
  },
];

export const memorySummary = (models: ReadonlyArray<ProviderModelOption>): ServerSummary =>
  decode(ServerSummary)({
    cwd: "/workspace/codething-mvp",
    environmentId: "env-memory",
    providers: [
      {
        instanceId: "devReplay",
        driver: "devReplay",
        displayName: "Replay (dev)",
        enabled: true,
        status: "ready",
        modelCount: models.length,
      },
    ],
  });

export const memoryThreads: Readonly<Record<string, ThreadDetail>> = {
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
