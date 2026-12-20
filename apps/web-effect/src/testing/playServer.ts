import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationProjectShell,
  OrchestrationV2ThreadShell,
  RunId,
  ServerProvider,
  WS_METHODS,
} from "@t3tools/contracts";
import type { FakeHost } from "@t3tools/client-runtime/testkit/FakeHost";
import * as Schema from "effect/Schema";

import { answer, subscription } from "./playWire.ts";

const CREATED_AT = "2026-01-01T00:00:00.000Z";

const decodeProvider = Schema.decodeUnknownSync(Schema.toCodecJson(ServerProvider));
const decodeProject = Schema.decodeUnknownSync(Schema.toCodecJson(OrchestrationProjectShell));
const decodeThread = Schema.decodeUnknownSync(Schema.toCodecJson(OrchestrationV2ThreadShell));

/** A ready provider the composer offers, as the wire carries it; `overrides` replace fields. */
export const provider = (
  overrides: Partial<typeof ServerProvider.Encoded> &
    Pick<typeof ServerProvider.Encoded, "instanceId">,
) =>
  decodeProvider({
    driver: overrides.instanceId,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: CREATED_AT,
    showInteractionModeToggle: true,
    supportedRuntimeModes: ["approval-required", "auto", "full-access"],
    models: [],
    skills: [],
    slashCommands: [],
    ...overrides,
  });

export const codex = provider({
  instanceId: "codex",
  displayName: "Codex",
  models: [
    {
      slug: "gpt-5",
      name: "GPT-5",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Reasoning",
            type: "select",
            options: [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium", isDefault: true },
              { id: "high", label: "High" },
            ],
          },
          { id: "fastMode", label: "Fast mode", type: "boolean" },
        ],
      },
    },
  ],
  slashCommands: [{ name: "usage-limits", description: "Show this provider's usage limits" }],
});

export const replay = provider({
  instanceId: "devReplay",
  driver: "devReplay",
  displayName: "Replay (dev)",
  supportedRuntimeModes: [],
  models: [{ slug: "showcase", name: "Showcase", isCustom: false, capabilities: null }],
  skills: [
    {
      name: "review",
      displayName: "Review",
      description: "Review the current diff",
      path: "/skills/review/SKILL.md",
      enabled: true,
    },
  ],
  slashCommands: [{ name: "compact", description: "Summarize the conversation" }],
});

export const project = (
  overrides: Partial<typeof OrchestrationProjectShell.Encoded> & { readonly id: string },
) =>
  decodeProject({
    title: "codething-mvp",
    workspaceRoot: "/workspace/codething-mvp",
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    ...overrides,
  });

export const thread = (
  overrides: Partial<typeof OrchestrationV2ThreadShell.Encoded> & {
    readonly id: string;
    readonly projectId: string;
  },
) =>
  decodeThread({
    title: "Try Effect UI",
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: overrides.id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  });

export const WORKSPACE_FILES = [
  "apps/web-effect/src/components/App.ts",
  "apps/web-effect/src/components/ThreadView.ts",
  "apps/web-effect/src/services/T3Server.ts",
];

export interface ComposerServer {
  readonly projects?: ReadonlyArray<OrchestrationProjectShell>;
  readonly threads?: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly files?: ReadonlyArray<string>;
  /** The prompt the server offers next on every thread. */
  readonly suggestion?: string;
}

const served = new WeakMap<FakeHost, ReturnType<typeof serve>>();

/**
 * What a composer reads from its server: the shell (`proj-1` with `thread-1`), a workspace to
 * search, and commands it accepts. Pass it as a host's `setup`; a later call on the same host
 * returns the subscriptions and request logs a test checks.
 */
export const serveComposer = (host: FakeHost, options: ComposerServer = {}) => {
  const existing = served.get(host);
  if (existing !== undefined) return existing;
  const created = serve(host, options);
  served.set(host, created);
  return created;
};

const serve = (host: FakeHost, options: ComposerServer) => {
  const projects = options.projects ?? [project({ id: "proj-1" })];
  const threads = options.threads ?? [thread({ id: "thread-1", projectId: "proj-1" })];
  const files = options.files ?? WORKSPACE_FILES;
  const shell = subscription(host, ORCHESTRATION_V2_WS_METHODS.subscribeShell, () => [
    {
      kind: "snapshot",
      snapshot: { schemaVersion: 1, snapshotSequence: 1, projects, threads, archivedThreads: [] },
    },
    { kind: "synchronized" },
  ]);
  const searches = answer(host, WS_METHODS.projectsSearchEntries, ({ query }) => {
    const q = query.trim().toLowerCase();
    const entries = files
      .filter((path) => q.length === 0 || path.toLowerCase().includes(q))
      .map((path) => ({ path, kind: "file" as const }));
    return { entries, truncated: false };
  });
  const commands = answer(host, ORCHESTRATION_V2_WS_METHODS.dispatchCommand, () => ({
    sequence: 2,
  }));
  const suggestions = subscription(
    host,
    ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion,
    () =>
      options.suggestion === undefined
        ? []
        : [{ runId: RunId.make("run-1"), text: options.suggestion }],
  );
  return { shell, searches, commands, suggestions };
};
