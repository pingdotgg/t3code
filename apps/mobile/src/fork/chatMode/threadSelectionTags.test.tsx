import {
  CHAT_THREAD_TAG,
  EnvironmentId,
  isChatThread,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  projection: null as OrchestrationV2ThreadProjection | null,
}));

vi.mock("@react-navigation/native", () => ({
  useRoute: () => ({
    params: { environmentId: "env-1", threadId: "thread-detail-1" },
  }),
}));
vi.mock("../../state/entities", () => ({
  useProject: () => null,
  useQuietThreadShell: () => null,
}));
vi.mock("../../state/threads", () => ({
  useEnvironmentThread: () => ({
    data: mocks.projection === null ? Option.none() : Option.some(mocks.projection),
  }),
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useRemoteEnvironmentRuntime: () => null,
  useSavedRemoteConnection: () => null,
}));
vi.mock("../../state/use-thread-outbox", () => ({
  useThreadOutboxMessages: () => ({}),
}));

import { useThreadSelection } from "../../state/use-thread-selection";

function makeProjection(tags?: ReadonlyArray<string>): OrchestrationV2ThreadProjection {
  const now = DateTime.makeUnsafe("2026-11-21T00:00:00.000Z");
  const threadId = ThreadId.make("thread-detail-1");
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project-1"),
      title: "Archived Chat thread",
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      linkedPullRequest: null,
      pullRequests: [],
      branchPullRequest: null,
      activeProviderThreadId: null,
      lineage: {
        rootThreadId: threadId,
        parentThreadId: null,
        relationshipToParent: null,
      },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "mobile",
      createdAt: now,
      updatedAt: now,
      archivedAt: now,
      settledOverride: null,
      settledAt: now,
      unsettledAt: null,
      activeOrderKey: null,
      autoSettleDisabledAt: null,
      pinnedAt: null,
      pinOrderKey: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: now,
      deletedAt: null,
      ...(tags !== undefined ? { tags } : {}),
    },
    nodes: [],
    runs: [],
    messages: [],
    turnItems: [],
    visibleTurnItems: [],
    proposedPlans: [],
    checkpoints: [],
    checkpointScopes: [],
    runtimeRequests: [],
    subagents: [],
    providerSessions: [],
    extensionStatuses: [],
    feedbackSubmissions: [],
    guestShares: [],
    pendingWorktreeSetup: null,
    worktreeSetupRuns: [],
    latestCommandSequence: 0,
  } as unknown as OrchestrationV2ThreadProjection;
}

function readSelectionFor(projection: OrchestrationV2ThreadProjection) {
  mocks.projection = projection;
  let captured: ReturnType<typeof useThreadSelection> | null = null;
  function Probe() {
    captured = useThreadSelection();
    return null;
  }
  renderToStaticMarkup(<Probe />);
  return captured!;
}

describe("useThreadSelection detail-fallback tag preservation (#521, #581)", () => {
  it("preserves t3:chat tags when synthesizing a shell from thread detail", () => {
    const selection = readSelectionFor(makeProjection([CHAT_THREAD_TAG]));
    expect(selection.selectedThread?.environmentId).toBe(EnvironmentId.make("env-1"));
    expect(selection.selectedThread?.source.tags).toEqual([CHAT_THREAD_TAG]);
    expect(isChatThread(selection.selectedThread!.source)).toBe(true);
  });

  it("preserves absence of t3:chat for Classic thread details", () => {
    const emptyTagSelection = readSelectionFor(makeProjection([]));
    expect(isChatThread(emptyTagSelection.selectedThread!.source)).toBe(false);

    const omittedTagSelection = readSelectionFor(makeProjection(undefined));
    expect(isChatThread(omittedTagSelection.selectedThread!.source)).toBe(false);
    expect("tags" in omittedTagSelection.selectedThread!.source).toBe(false);
  });
});
