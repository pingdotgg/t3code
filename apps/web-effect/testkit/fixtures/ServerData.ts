import {
  GitRefName,
  type VcsStatusStreamEvent,
  OrchestrationProjectShell,
  OrchestrationV2ThreadShell,
  PullRequestListEntry,
  ServerProvider,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const CREATED_AT = "2026-01-01T00:00:00.000Z";

const decodeProvider = Schema.decodeUnknownSync(Schema.toCodecJson(ServerProvider));
const decodeProject = Schema.decodeUnknownSync(Schema.toCodecJson(OrchestrationProjectShell));
const decodePullRequest = Schema.decodeUnknownSync(Schema.toCodecJson(PullRequestListEntry));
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

/** The Codex provider as the wire carries it, for a test that changes some of its fields. */
export const CODEX_ENCODED = {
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
} satisfies Partial<typeof ServerProvider.Encoded>;

export const codex = provider(CODEX_ENCODED);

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

/** The workspace a fake server searches and reads, by path. */
export const WORKSPACE_FILES: Readonly<Record<string, string>> = {
  "README.md":
    "# codething-mvp\n\nA minimal GUI for coding agents.\n\n## Getting started\n\nRun `vp i` and then `vp run dev`.\n",
  "apps/web-effect/src/components/App.ts": "",
  "apps/web-effect/src/components/ThreadView.ts": "",
  "apps/web-effect/src/services/T3Server.ts": "",
};

const pullRequest = (
  overrides: Partial<typeof PullRequestListEntry.Encoded> & { readonly number: number },
) =>
  decodePullRequest({
    provider: "github",
    host: "github.com",
    projectId: "proj-1",
    projectTitle: "codething-mvp",
    repository: "pingdotgg/t3code",
    title: "Pull request",
    url: `https://github.com/pingdotgg/t3code/pull/${overrides.number}`,
    author: { login: "julius", name: null, avatarUrl: null },
    headBranch: "feature",
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 0,
    deletions: 0,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    viewerReviewRequested: false,
    labels: [],
    ...overrides,
  });

export const PULL_REQUESTS = [
  pullRequest({
    number: 142,
    title: "feat(web-effect): port T3 Code web app to @effect/ui",
    headBranch: "feat/effect-ui",
  }),
];

/** A local speech model, downloaded and ready, as `/api/voice/status` answers. */
export const READY_SPEECH_STATUS = {
  supported: true,
  state: "ready",
  modelId: "base-en",
  model: "Base (English)",
  size: 150_000_000,
  supportsStreaming: false,
  supportsTranslation: false,
  supportsConcurrentPreparation: true,
  acceleration: "auto",
  modelUnloadTimeout: "min_15",
  gpuDevices: [],
};

/** A clean checkout on `main` with no remote, as a VCS status snapshot reports it. */
export const CLEAN_MAIN_CHECKOUT: VcsStatusStreamEvent = {
  _tag: "snapshot",
  local: {
    isRepo: true,
    hasPrimaryRemote: false,
    isDefaultRef: true,
    refName: GitRefName.make("main"),
    hasWorkingTreeChanges: false,
    workingTree: { files: [], insertions: 0, deletions: 0 },
  },
  remote: { hasUpstream: false, aheadCount: 0, behindCount: 0, pr: null },
};

/** The local speech model `READY_SPEECH_STATUS` names, as the model catalog lists it. */
export const SPEECH_MODEL = {
  id: "base-en",
  name: "Base (English)",
  description: "Fast and small.",
  size: 150_000_000,
  languages: ["en"],
  accuracy: 0.8,
  speed: 0.9,
  recommended: true,
  supportsStreaming: false,
  supportsLanguageDetection: false,
  supportsTranslation: false,
};
