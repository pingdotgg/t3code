import { RegistryContext } from "@effect/atom-react";
import {
  BOT_QUESTIONS_FILE,
  BOT_TODO_FILE,
  type BotQuestion,
} from "@t3tools/client-runtime/state/bot-work";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
  EnvironmentThreadStructure,
} from "@t3tools/client-runtime/state/models";
import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EMPTY_THREAD_HISTORY_META } from "@t3tools/client-runtime/state/threads";
import {
  AuthStandardClientScopes,
  botThreadId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type AuthSessionState,
  type BotTokenUsage,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { environmentCatalog } from "~/connection/catalog";
import { setFloatingBotWorkOpen, useFloatingBotStore } from "~/floatingBotStore";
import {
  botEnvironmentIdsAtom,
  botTargetAtom,
  botWorkspaceRootAtom,
  connectedEnvironmentIdsAtom,
  pairedBotPeersAtom,
  pairedBotTokensSupportedAtom,
  pairedBotWorkSourcesAtom,
} from "~/state/bot";
import { botSync } from "~/state/botSync";
import { environmentSummaries } from "~/state/presentation";
import { orchestrationEnvironment } from "~/state/orchestration";
import { environmentProjects, projectEnvironment } from "~/state/projects";
import {
  primaryServerKeybindingsAtom,
  providersByEnvironmentIgnoringCheckedAtAtom,
  serverEnvironment,
} from "~/state/server";
import { environmentSession } from "~/state/session";
import { environmentThreadDetails, environmentThreadShells, threadFamilies } from "~/state/threads";
import { render } from "../../../test/render";
import { FloatingBotHost } from "../FloatingBotHost";
import { FloatingBotWorkSidebar } from "./FloatingBotWorkSidebar";

const ENVIRONMENT_ID = EnvironmentId.make("env-floating-work-test");
const BOT_THREAD_ID = botThreadId(ENVIRONMENT_ID);
const PROJECT_ID = ProjectId.make("project-t3code");
const GROUP_ID = "group-bot";
const CLAUDE_INSTANCE = ProviderInstanceId.make("claudeAgent");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const MODEL_SELECTION = { instanceId: CLAUDE_INSTANCE, model: "claude-opus-4-6" } as const;
const AT = DateTime.makeUnsafe("2026-12-21T05:00:00.000Z");
const PROVIDER_THREAD_ID = ProviderThreadId.make("bot-provider-thread");
const SESSION_ID = ProviderSessionId.make("bot-session-1");
const RUN_ID = RunId.make("bot-run-1");

const AUTHENTICATED_SESSION_ATOM = Atom.make<AsyncResult.AsyncResult<AuthSessionState, unknown>>(
  AsyncResult.success({
    authenticated: true as const,
    auth: {
      policy: "loopback-browser" as const,
      bootstrapMethods: ["one-time-token" as const],
      sessionMethods: ["browser-session-cookie" as const],
      sessionCookieName: "t3_session",
    },
    scopes: AuthStandardClientScopes,
  }),
);
const NULL_SETTINGS_ATOM =
  Atom.make<
    ReturnType<typeof serverEnvironment.settingsValueAtom> extends Atom.Atom<infer A> ? A : never
  >(null);

const TEST_PROJECT: EnvironmentProject = {
  environmentId: ENVIRONMENT_ID,
  id: PROJECT_ID,
  title: "t3code",
  workspaceRoot: "/Users/dev/t3code",
  defaultModelSelection: MODEL_SELECTION,
  scripts: [],
  createdAt: "2026-12-20T00:00:00.000Z",
  updatedAt: "2026-12-21T05:00:00.000Z",
};

function makeRawShell(
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  return {
    id: BOT_THREAD_ID,
    projectId: PROJECT_ID,
    title: "Bot",
    providerInstanceId: CLAUDE_INSTANCE,
    modelSelection: MODEL_SELECTION,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: PROVIDER_THREAD_ID,
    lineage: {
      rootThreadId: BOT_THREAD_ID,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: RUN_ID,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: AT,
    hasActionableProposedPlan: false,
    itemCount: 2,
    visibleItemCount: 2,
    createdAt: AT,
    updatedAt: AT,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: AT,
    deletedAt: null,
    ...overrides,
  };
}

function makeBotStructure(rawShell: OrchestrationV2ThreadShell): {
  readonly structure: EnvironmentThreadStructure;
  readonly timelineItems: ReadonlyArray<{
    readonly position: number;
    readonly visibility: "local";
    readonly sourceThreadId: ThreadId;
    readonly sourceItemId: TurnItemId;
    readonly item: OrchestrationV2TurnItem;
  }>;
} {
  const userItem: OrchestrationV2TurnItem = {
    id: TurnItemId.make("item-user-1"),
    threadId: BOT_THREAD_ID,
    runId: RUN_ID,
    nodeId: null,
    providerThreadId: PROVIDER_THREAD_ID,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: AT,
    completedAt: AT,
    updatedAt: AT,
    type: "user_message",
    messageId: MessageId.make("msg-u-1"),
    text: "Check the floating sidebar tasks",
    attachments: [],
    inputIntent: "turn_start",
    createdBy: "user",
    creationSource: "web",
  };
  const assistantTimelineItem: OrchestrationV2TurnItem = {
    id: TurnItemId.make("item-assistant-1"),
    threadId: BOT_THREAD_ID,
    runId: RUN_ID,
    nodeId: null,
    providerThreadId: PROVIDER_THREAD_ID,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 2,
    status: "completed",
    title: null,
    startedAt: AT,
    completedAt: AT,
    updatedAt: AT,
    type: "assistant_message",
    messageId: MessageId.make("msg-a-1"),
    text: "I have one question and one agent running.",
    streaming: false,
  };
  const turnItems: EnvironmentThreadStructure["projection"]["turnItems"] = [
    userItem,
    {
      id: assistantTimelineItem.id,
      threadId: BOT_THREAD_ID,
      runId: RUN_ID,
      nodeId: null,
      providerThreadId: PROVIDER_THREAD_ID,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 2,
      status: "completed",
      title: null,
      startedAt: AT,
      completedAt: AT,
      type: "assistant_message",
      messageId: assistantTimelineItem.messageId,
      streaming: false,
    },
  ];
  const timelineItems = [userItem, assistantTimelineItem].map((item, position) => ({
    position,
    visibility: "local" as const,
    sourceThreadId: BOT_THREAD_ID,
    sourceItemId: item.id,
    item,
  }));
  return {
    timelineItems,
    structure: {
      environmentId: ENVIRONMENT_ID,
      projection: {
        thread: {
          id: rawShell.id,
          projectId: rawShell.projectId,
          title: rawShell.title,
          providerInstanceId: rawShell.providerInstanceId,
          modelSelection: rawShell.modelSelection,
          runtimeMode: rawShell.runtimeMode,
          interactionMode: rawShell.interactionMode,
          branch: rawShell.branch,
          worktreePath: rawShell.worktreePath,
          activeProviderThreadId: PROVIDER_THREAD_ID,
          lineage: rawShell.lineage,
          forkedFrom: null,
          createdBy: rawShell.createdBy,
          creationSource: rawShell.creationSource,
          createdAt: AT,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          deletedAt: null,
        },
        runs: [
          {
            id: RUN_ID,
            threadId: BOT_THREAD_ID,
            ordinal: 1,
            providerInstanceId: CLAUDE_INSTANCE,
            modelSelection: MODEL_SELECTION,
            providerThreadId: PROVIDER_THREAD_ID,
            userMessageId: MessageId.make("msg-u-1"),
            rootNodeId: null,
            activeAttemptId: null,
            status: "completed",
            requestedAt: AT,
            startedAt: AT,
            completedAt: AT,
            checkpointId: null,
            contextHandoffId: null,
          },
        ],
        attempts: [],
        nodes: [],
        subagents: [],
        providerSessions: [],
        providerThreads: [
          {
            id: PROVIDER_THREAD_ID,
            driver: CLAUDE_DRIVER,
            providerInstanceId: CLAUDE_INSTANCE,
            providerSessionId: SESSION_ID,
            appThreadId: BOT_THREAD_ID,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            pendingBackgroundTasks: [],
            contextUsage: {
              usedTokens: 84_000,
              maxTokens: 200_000,
            },
            nativeMetadata: null,
            goal: null,
            createdAt: AT,
            updatedAt: AT,
          },
        ],
        providerTurns: [],
        runtimeRequests: [],
        messages: [],
        plans: [],
        turnItems,
        checkpointScopes: [],
        checkpoints: [],
        contextHandoffs: [],
        contextTransfers: [],
        visibleTurnItems: turnItems.map((item, position) => ({
          position,
          visibility: "local" as const,
          sourceThreadId: BOT_THREAD_ID,
          sourceItemId: item.id,
          item,
        })),
      },
    },
  };
}

const SAMPLE_QUESTIONS: ReadonlyArray<BotQuestion> = [
  {
    id: 1,
    text: "Which breakpoint should switch the sidebar to overlay?",
    options: ["640px", "720px"],
    recommended: "640px",
    reason: "Matches mobile Fold docked widths.",
    status: "pending",
    answer: null,
    askedAt: "2026-12-21T04:50:00.000Z",
    resolvedAt: null,
    closeReason: null,
    messageToolUseId: null,
  },
];

const SAMPLE_TODOS_JSON = JSON.stringify([
  {
    id: "todo-open-1",
    parentId: null,
    title: "Verify Windows glass fallback",
    text: "Confirm width resize and CSS backdrop fallback on Windows.",
    status: "doing",
    dueAt: null,
  },
  {
    id: "todo-review-group",
    parentId: null,
    title: "PR #137 cleanup items",
    text: "Shared client-runtime extraction checks.",
    status: "review",
    reviewGroup: true,
    dueAt: null,
  },
  {
    id: "todo-review-sub-group",
    parentId: "todo-review-group",
    title: "Client runtime refactors",
    text: "Bot work state and token helpers.",
    status: "review",
    reviewGroup: true,
    dueAt: null,
  },
  {
    id: "todo-review-sub-sub-group",
    parentId: "todo-review-sub-group",
    title: "Bot state extraction",
    text: "Shared tree and rollup logic.",
    status: "review",
    reviewGroup: true,
    dueAt: null,
  },
  {
    id: "todo-review-1",
    parentId: "todo-review-sub-sub-group",
    title: "Extract shared bot state helpers",
    text: "PR #137 merged into main.",
    status: "review",
    dueAt: null,
  },
  {
    id: "todo-review-overflow-group",
    parentId: "todo-review-sub-sub-group",
    title: "Overflow subgroup",
    text: "Level 4 group clamped safely.",
    status: "review",
    reviewGroup: true,
    dueAt: null,
  },
  {
    id: "todo-review-2",
    parentId: "todo-review-overflow-group",
    title: "Unify bot token rollup helpers",
    text: "Shared across web and mobile.",
    status: "review",
    dueAt: null,
  },
  {
    id: "todo-closed-1",
    parentId: null,
    title: "Audit mobile BotWorkPanel tabs",
    text: "Audit mobile BotWorkPanel tabs",
    status: "done",
    autoClosed: true,
    autoCloseReason: "Confirmed complete in thread.",
    dueAt: null,
    closedAt: "2026-12-21T03:00:00.000Z",
  },
]);

const SAMPLE_TOKEN_USAGE: BotTokenUsage = {
  window: "24h",
  since: "2026-12-20T05:00:00.000Z",
  readAt: "2026-12-21T05:00:00.000Z",
  items: [
    {
      key: "main",
      source: "main",
      title: null,
      threadId: BOT_THREAD_ID,
      status: null,
      model: "claude-opus-4-6",
      runs: 4,
      totals: {
        uncachedInputTokens: 15_000,
        cachedInputTokens: 120_000,
        cacheCreationTokens: 8_000,
        outputTokens: 9_500,
        reasoningTokens: 0,
      },
      cacheWriteReported: true,
      costUsd: 1.42,
      unpricedTurns: 0,
      unmeasuredTurns: 0,
      otherTokens: null,
      lastActivityAt: "2026-12-21T04:55:00.000Z",
      running: [],
    },
  ],
  hours: [
    {
      hourStart: "2026-12-21T03:00:00.000Z",
      main: 62_000,
      routine: 12_000,
      delegation: 28_000,
    },
    {
      hourStart: "2026-12-21T04:00:00.000Z",
      main: 90_500,
      routine: 0,
      delegation: 44_000,
    },
  ],
  remoteDelegations: [],
  pricing: "fresh",
};

function createSeededRegistry() {
  const group = {
    id: GROUP_ID,
    name: "Bot",
    icon: null,
    sortOrder: 0,
    collapsed: false,
    createdAt: AT,
    updatedAt: AT,
  };
  const botRaw = makeRawShell({ group } as never);
  const botShell = presentThreadShell(ENVIRONMENT_ID, botRaw);
  const childRaw = makeRawShell({
    id: ThreadId.make("thread-child-1"),
    title: "Add floating work sidebar",
    branch: "feat/floating-bot-work-sidebar",
    group,
    createdBy: "agent",
    creationSource: "mcp",
    status: "running",
    activeRunId: RunId.make("child-run-1"),
    latestRunId: RunId.make("child-run-1"),
    lineage: {
      rootThreadId: ThreadId.make("thread-child-1"),
      parentThreadId: null,
      relationshipToParent: null,
    },
  } as never);
  const childShell = presentThreadShell(ENVIRONMENT_ID, childRaw);
  const shells: ReadonlyArray<EnvironmentThreadShell> = [botShell, childShell];
  const { structure: botStructure, timelineItems } = makeBotStructure(botRaw);
  const target = { environmentId: ENVIRONMENT_ID, threadId: BOT_THREAD_ID };

  const botShellAtom = Atom.make<EnvironmentThreadShell | null>(botShell);
  const childShellAtom = Atom.make<EnvironmentThreadShell | null>(childShell);
  const nullShellAtom = Atom.make<EnvironmentThreadShell | null>(null);
  const projectionAtom = Atom.make<EnvironmentThreadStructure | null>(botStructure);
  const historyAtom = Atom.make(EMPTY_THREAD_HISTORY_META);
  const visibleItemsAtom = Atom.make(botStructure.projection.visibleTurnItems);
  const timelineItemsAtom = Atom.make(timelineItems);
  const emptySubagentsAtom = Atom.make<ReadonlyArray<never>>([]);
  const nullRunStopAtom = Atom.make(null);
  const nullQueueAtom = Atom.make(null);
  const mountNoopAtom = Atom.make(undefined);
  const serverConfigAtom = Atom.make({
    environment: {
      environmentId: ENVIRONMENT_ID,
      label: "mbp-m3",
      platform: { os: "darwin", machine: "mac" },
      capabilities: { botTokenUsage: true },
    },
    bot: {
      workspaceRoot: "/Users/dev/.t3/bot",
      projectId: PROJECT_ID,
      threadId: BOT_THREAD_ID,
    },
    providers: [
      {
        instanceId: CLAUDE_INSTANCE,
        driver: CLAUDE_DRIVER,
        displayName: "Claude",
        status: "ready",
        enabled: true,
        models: [],
        slashCommands: [{ name: "compact", description: "Compact context" }],
      },
    ],
    settings: {},
  } as never);
  const connectedStateAtom = Atom.make(AsyncResult.success({ phase: "connected" as const }));
  const nullSyncStatusAtom = Atom.make(null);
  const emptyPeerWorkAtom = Atom.make<ReadonlyArray<never>>([]);

  const shellLookup = (ref: { readonly threadId: ThreadId }) => {
    if (ref.threadId === BOT_THREAD_ID) return botShellAtom;
    if (ref.threadId === childShell.id) return childShellAtom;
    return nullShellAtom;
  };
  vi.spyOn(environmentThreadShells, "quietThreadShellAtom").mockImplementation(
    shellLookup as never,
  );
  vi.spyOn(environmentThreadShells, "threadShellAtom").mockImplementation(shellLookup as never);
  vi.spyOn(environmentThreadShells, "descendantSubagentsAtom").mockReturnValue(
    emptySubagentsAtom as never,
  );
  vi.spyOn(environmentThreadDetails, "quietThreadAtom").mockReturnValue(projectionAtom as never);
  vi.spyOn(environmentThreadDetails, "historyAtom").mockReturnValue(historyAtom as never);
  vi.spyOn(environmentThreadDetails, "visibleTurnItemsAtom").mockReturnValue(
    visibleItemsAtom as never,
  );
  vi.spyOn(environmentThreadDetails, "timelineVisibleTurnItemsAtom").mockReturnValue(
    timelineItemsAtom as never,
  );
  vi.spyOn(environmentThreadDetails, "runStopAtom").mockReturnValue(nullRunStopAtom as never);
  vi.spyOn(environmentThreadDetails, "queueWorkflowAtom").mockReturnValue(nullQueueAtom as never);
  vi.spyOn(threadFamilies, "mountAtom").mockReturnValue(mountNoopAtom as never);
  vi.spyOn(environmentSession, "sessionStateAtom").mockReturnValue(
    AUTHENTICATED_SESSION_ATOM as ReturnType<typeof environmentSession.sessionStateAtom>,
  );
  vi.spyOn(serverEnvironment, "configValueAtom").mockReturnValue(serverConfigAtom as never);
  vi.spyOn(serverEnvironment, "settingsValueAtom").mockReturnValue(NULL_SETTINGS_ATOM);
  vi.spyOn(environmentCatalog, "stateAtom").mockReturnValue(connectedStateAtom as never);
  vi.spyOn(botSync, "statusValueAtom").mockReturnValue(nullSyncStatusAtom as never);
  vi.spyOn(botSync, "peerWorkValueAtom").mockReturnValue(emptyPeerWorkAtom as never);

  const todosAtom = Atom.make(
    AsyncResult.success({ exists: true, contents: SAMPLE_TODOS_JSON, truncated: false }),
  );
  const questionsAtom = Atom.make(
    AsyncResult.success({
      exists: true,
      contents: JSON.stringify({ version: 1, questions: SAMPLE_QUESTIONS }),
      truncated: false,
    }),
  );
  const missingAtom = Atom.make(
    AsyncResult.success({ exists: false, contents: "", truncated: false }),
  );
  vi.spyOn(projectEnvironment, "readFile").mockImplementation(({ input }) => {
    if (input.relativePath === BOT_TODO_FILE) return todosAtom as never;
    if (input.relativePath === BOT_QUESTIONS_FILE) return questionsAtom as never;
    return missingAtom as never;
  });

  const tokenUsageAtom = Atom.make(AsyncResult.success(SAMPLE_TOKEN_USAGE));
  vi.spyOn(orchestrationEnvironment, "botTokenUsage").mockReturnValue(tokenUsageAtom as never);

  const atoms: Array<Atom.Atom<unknown>> = [];
  const seed = <A,>(atom: Atom.Atom<A>, value: A) => {
    atoms.push(atom);
    return Atom.initialValue(atom, value, { skipInitialRun: true });
  };
  const registry = AtomRegistry.make({
    initialValues: [
      seed(botTargetAtom, target),
      seed(botEnvironmentIdsAtom, [ENVIRONMENT_ID]),
      seed(botWorkspaceRootAtom(ENVIRONMENT_ID), "/Users/dev/.t3/bot"),
      seed(connectedEnvironmentIdsAtom, new Set([ENVIRONMENT_ID])),
      seed(pairedBotPeersAtom(target), [
        { environmentId: ENVIRONMENT_ID, threadId: BOT_THREAD_ID, peerLabel: "mbp-m3" },
      ]),
      seed(pairedBotTokensSupportedAtom(target), true),
      seed(pairedBotWorkSourcesAtom(target), {
        peers: [{ environmentId: ENVIRONMENT_ID, threadId: BOT_THREAD_ID, peerLabel: "mbp-m3" }],
        botGroupIds: new Set([GROUP_ID]),
        peerDelegations: [],
        connectedEnvironmentIds: new Set([ENVIRONMENT_ID]),
        peerWorkSnapshots: [],
      }),
      seed(environmentProjects.projectsAtom, [TEST_PROJECT]),
      seed(environmentThreadShells.visibleThreadShellsAtom, shells),
      seed(environmentThreadShells.quietThreadShellsAtom, shells),
      seed(providersByEnvironmentIgnoringCheckedAtAtom, new Map([[ENVIRONMENT_ID, []]])),
      seed(primaryServerKeybindingsAtom, []),
      seed(environmentSummaries.identitiesAtom, [
        { environmentId: ENVIRONMENT_ID, label: "mbp-m3" },
      ]),
      seed(environmentSummaries.machineByIdAtom, new Map([[ENVIRONMENT_ID, "laptop" as const]])),
      seed(
        environmentCatalog.catalogAtom,
        AsyncResult.success({
          isReady: true,
          entries: new Map([
            [
              ENVIRONMENT_ID,
              {
                target: {
                  _tag: "PrimaryConnectionTarget",
                  environmentId: ENVIRONMENT_ID,
                  label: "mbp-m3",
                  httpBaseUrl: "http://127.0.0.1:3773",
                },
                routes: [],
                enabled: true,
              },
            ],
          ]),
        }) as never,
      ),
      seed(environmentCatalog.catalogValueAtom, {
        isReady: true,
        entries: new Map([
          [
            ENVIRONMENT_ID,
            {
              target: {
                _tag: "PrimaryConnectionTarget",
                environmentId: ENVIRONMENT_ID,
                label: "mbp-m3",
                httpBaseUrl: "http://127.0.0.1:3773",
              },
              routes: [],
              enabled: true,
            },
          ],
        ]),
      } as never),
    ],
  });
  for (const atom of atoms) registry.mount(atom);
  return {
    registry,
    [Symbol.dispose]() {
      registry.dispose();
      vi.restoreAllMocks();
      window.localStorage.removeItem("t3code:floating-bot-work-tab:v1");
      window.localStorage.removeItem("t3code:floating-bot-work-open:v1");
      useFloatingBotStore.setState({
        open: false,
        mounted: false,
        expanded: false,
        workOpen: false,
        workAutoWidened: false,
        workAutoHeightened: false,
      });
    },
  };
}

it("switches across Coding, Questions, To-dos, and Tokens tabs modeled on mobile BotWorkPanel", async () => {
  using fixture = createSeededRegistry();
  const onCloseSidebar = vi.fn();
  const onJumpToMessage = vi.fn();

  await using screen = await render(
    <RegistryContext value={fixture.registry}>
      <div className="flex h-[560px] w-[340px] p-2">
        <FloatingBotWorkSidebar
          target={{ environmentId: ENVIRONMENT_ID, threadId: BOT_THREAD_ID }}
          layoutMode="wide"
          onCloseSidebar={onCloseSidebar}
          onOpenMain={vi.fn()}
          onCloseBot={vi.fn()}
          onJumpToMessage={onJumpToMessage}
          onError={vi.fn()}
        />
      </div>
    </RegistryContext>,
    { router: "/" },
  );

  // Coding tab renders repo tree and running child agent
  await expect.element(screen.getByRole("tab", { name: "Coding" })).toBeVisible();
  await expect.element(screen.getByText("Add floating work sidebar")).toBeVisible();
  await expect.element(screen.getByText("t3code")).toBeVisible();

  // Questions tab shows count badge and renders pending question with Recommended option + Send footer
  await userEvent.click(screen.getByRole("tab", { name: /Questions · 1/ }));
  await expect
    .element(screen.getByText(/Which breakpoint should switch the sidebar to overlay\?/))
    .toBeVisible();
  await expect.element(screen.getByRole("button", { name: /Send 1 answer/ })).toBeVisible();

  // To-dos tab shows Open, Waiting for review (3-level nested review group + Close all), and auto-closed badge in Closed
  await userEvent.click(screen.getByRole("tab", { name: /To-dos · 2/ }));
  await expect.element(screen.getByText("Verify Windows glass fallback")).toBeVisible();
  await expect.element(screen.getByText("PR #137 cleanup items")).toBeVisible();
  await expect.element(screen.getByText("2 items")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Close all" })).toBeVisible();

  // Expanding levels 1 -> 2 -> 3 reveals nested groups, leaf items, and an auto-expanded level-4
  // overflow group clamped at indent 3; unchecking a deep leaf under a staged level-1 group splits
  // the batch down to the remaining sibling.
  await userEvent.click(screen.getByRole("button", { name: /^PR #137 cleanup items/ }));
  await expect.element(screen.getByText("Client runtime refactors")).toBeVisible();
  expect(document.querySelector('[data-review-group-level="2"]')).not.toBeNull();
  await userEvent.click(screen.getByRole("button", { name: /^Client runtime refactors/ }));
  await expect.element(screen.getByText("Bot state extraction")).toBeVisible();
  expect(document.querySelector('[data-review-group-level="3"]')).not.toBeNull();
  await userEvent.click(screen.getByRole("button", { name: /^Bot state extraction/ }));
  await expect.element(screen.getByText("Extract shared bot state helpers")).toBeVisible();
  await expect.element(screen.getByText("Unify bot token rollup helpers")).toBeVisible();
  const maxIndent = Math.max(
    ...Array.from(document.querySelectorAll<HTMLElement>("[data-indent-level]"), (el) =>
      Number(el.dataset.indentLevel ?? "0"),
    ),
  );
  expect(maxIndent).toBe(3);
  await userEvent.click(
    screen.getByRole("button", { name: /Close group “PR #137 cleanup items”/ }),
  );
  await expect.element(screen.getByRole("button", { name: "Send 2" })).toBeVisible();
  await userEvent.click(
    screen.getByRole("button", {
      name: "Keep Unify bot token rollup helpers waiting for review",
    }),
  );
  await expect.element(screen.getByRole("button", { name: "Send 1" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Don't send" }));

  await userEvent.click(screen.getByRole("button", { name: /Closed to-dos/ }));
  await expect.element(screen.getByText("Auto-closed")).toBeVisible();
  await expect.element(screen.getByText("Confirmed complete in thread.")).toBeVisible();

  // Tokens tab shows Estimated cost and Usage over time
  await userEvent.click(screen.getByRole("tab", { name: "Tokens" }));
  await expect.element(screen.getByText("Estimated cost")).toBeVisible();
  await expect.element(screen.getByText(/\$1\.42/).first()).toBeVisible();

  // Close sidebar button calls callback
  await userEvent.click(
    screen.getByRole("button", { name: "Close agents, questions, and to-dos" }),
  );
  expect(onCloseSidebar).toHaveBeenCalledTimes(1);
});

it("renders chat + work sidebar side by side when wide and as a toggled overlay when narrow", async () => {
  using fixture = createSeededRegistry();
  useFloatingBotStore.setState({
    open: true,
    mounted: true,
    expanded: false,
    workOpen: false,
    workAutoWidened: false,
    workAutoHeightened: false,
  });

  await page.viewport(960, 720);
  await using _screen = await render(
    <RegistryContext value={fixture.registry}>
      <FloatingBotHost />
    </RegistryContext>,
    { router: "/" },
  );

  // Badge on work toggle shows waitingQuestions (1) + reviewTodos (2) = 3
  const workToggle = page.getByRole("button", { name: /Show work panel/ });
  await expect.element(workToggle).toBeVisible();
  expect(document.querySelector('[data-slot="floating-bot-work-badge"]')?.textContent).toBe("3");

  // Clicking opens the sidebar in wide side-by-side mode on a 960px viewport
  await userEvent.click(workToggle);
  await expect
    .element(page.getByRole("complementary", { name: "Agents, questions, and to-dos" }))
    .toBeVisible();
  expect(
    document
      .querySelector('[data-slot="floating-bot-work-sidebar"]')
      ?.getAttribute("data-layout-mode"),
  ).toBe("wide");
  expect(
    document
      .querySelector('[data-slot="floating-bot-chat-column"]')
      ?.hasAttribute("data-floating-glass-suppressed"),
  ).toBe(false);

  // Shrinking the viewport below 640px switches live to narrow toggled overlay and suppresses hidden chat glass
  await page.viewport(420, 720);
  await expect
    .poll(() =>
      document
        .querySelector('[data-slot="floating-bot-work-sidebar"]')
        ?.getAttribute("data-layout-mode"),
    )
    .toBe("narrow");
  expect(
    document
      .querySelector('[data-slot="floating-bot-chat-column"]')
      ?.hasAttribute("data-floating-glass-suppressed"),
  ).toBe(true);

  setFloatingBotWorkOpen(false);
  await expect
    .poll(() => document.querySelector('[data-slot="floating-bot-work-sidebar"]'))
    .toBeNull();
});
