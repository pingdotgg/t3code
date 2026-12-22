import "~/index.css";
import type { ComponentProps } from "react";
import * as DateTime from "effect/DateTime";
import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  AuthSourceControlWriteScope,
  EnvironmentId,
  MessageId,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  type ServerProvider,
  ThreadId,
  type AuthSessionState,
  type ScopedThreadRef,
  ThreadIssueLink,
  type ThreadLimitShares,
  type ThreadPullRequestLink,
  type VcsRef,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const decodeIssueLink = Schema.decodeUnknownSync(ThreadIssueLink);
const SCRATCH_ROOT = "/home/user/.t3/scratch";

const state = vi.hoisted(() => ({
  projection: null as OrchestrationV2ThreadProjection | null,
  workspaceRoot: "",
  folder: "",
  pullRequests: [] as unknown[],
  issues: [] as unknown[],
  configLoaded: true,
  configAtom: null as unknown,
  hasServerThread: true,
  statusAtom: null as unknown,
  refsAtom: null as unknown,
  limitSharesAtom: null as unknown,
  providersAtom: null as unknown,
}));

// The read of t3.json is a cache: a re-read is the only way to see what is on disk now.
const t3File = vi.hoisted(() => ({
  disk: "",
  cached: "",
  listeners: new Set<() => void>(),
}));

vi.mock(import("~/components/files/projectFilesQueryState"), async (importOriginal) => {
  const actual = await importOriginal();
  const { useSyncExternalStore } = await import("react");
  return {
    ...actual,
    useProjectFileQuery: ((_environmentId: unknown, _cwd: string, relativePath: string | null) => {
      const contents = useSyncExternalStore(
        (listener) => {
          t3File.listeners.add(listener);
          return () => t3File.listeners.delete(listener);
        },
        () => t3File.cached,
      );
      const refresh = () => {
        t3File.cached = t3File.disk;
        for (const listener of t3File.listeners) listener();
      };
      const data =
        relativePath === "t3.json" && contents !== ""
          ? { relativePath, contents, byteLength: contents.length, truncated: false }
          : null;
      return {
        data,
        error: null,
        isPending: false,
        readError: null,
        isNotFile: false,
        isFile: data !== null,
        refresh,
      };
    }) as never,
  };
});

vi.mock(import("~/state/entities"), async (importOriginal) => {
  const threadShell = (ref: unknown) =>
    ref === null || !state.hasServerThread
      ? null
      : {
          id: "thread",
          environmentId: "environment",
          projectId: "project",
          worktreePath: state.folder,
          branch: null,
          runtime: null,
          pullRequests: state.pullRequests,
          issues: state.issues,
        };
  return {
    ...(await importOriginal()),
    useProject: ((ref: unknown) =>
      ref === null
        ? null
        : {
            id: "project",
            environmentId: "environment",
            title: state.workspaceRoot === SCRATCH_ROOT ? "No project" : "plain",
            workspaceRoot: state.workspaceRoot,
            scripts: [],
          }) as never,
    useProjects: (() => []) as never,
    useQuietThreadProjection: ((ref: unknown) =>
      ref === null || state.projection === null ? null : { projection: state.projection }) as never,
    useThreadHasSubagents: () => Boolean(state.projection?.subagents.length),
    useThreadRelationshipShells: (() =>
      state.projection ? [state.projection.thread] : []) as never,
    useQuietThreadShell: threadShell as never,
    readThreadShell: threadShell as never,
    useThreadIssueLinks: (() => state.issues) as never,
    useServerConfigs: (() =>
      new Map(
        state.configLoaded
          ? [
              [
                EnvironmentId.make("environment"),
                {
                  scratchWorkspaceRoot: SCRATCH_ROOT,
                  environment: { capabilities: { pullRequests: true } },
                },
              ],
            ]
          : [],
      )) as never,
    useServerConfigEnvironmentIds: () =>
      new Set(state.configLoaded ? [EnvironmentId.make("environment")] : []),
  };
});
vi.mock(import("~/state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => state.configAtom) as never,
      threadLimitShares: (() => state.limitSharesAtom) as never,
      providersValueAtom: ((environmentId: EnvironmentId) =>
        state.providersAtom ?? actual.serverEnvironment.providersValueAtom(environmentId)) as never,
    },
  };
});
vi.mock(import("~/state/session"), async (importOriginal) => {
  const actual = await importOriginal();
  const session = Atom.make(
    AsyncResult.success({
      authenticated: true,
      scopes: [AuthSourceControlWriteScope],
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["bearer-access-token"],
        sessionCookieName: "t3_session",
      },
    } as const satisfies AuthSessionState),
  );
  return {
    ...actual,
    environmentSession: {
      ...actual.environmentSession,
      sessionStateAtom: (() => session) as never,
    },
  };
});
// Neither folder is a repository by default, which is what the server reports for both.
vi.mock(import("~/state/vcs"), async (importOriginal) => {
  const actual = await importOriginal();
  const notARepo = Atom.make(
    AsyncResult.success({
      isRepo: false,
      hasPrimaryRemote: false,
      isDefaultRef: false,
      refName: null,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      hasUpstream: false,
      aheadCount: 0,
      behindCount: 0,
      aheadOfDefaultCount: 0,
      pr: null,
    }),
  );
  return {
    ...actual,
    vcsEnvironment: {
      ...actual.vcsEnvironment,
      status: (() => state.statusAtom ?? notARepo) as never,
      listRefs: (() => state.refsAtom) as never,
      refreshLocalStatusForPicker: {
        ...actual.vcsEnvironment.refreshLocalStatusForPicker,
        run: () => Effect.void,
      } as never,
      switchRef: {
        ...actual.vcsEnvironment.switchRef,
        run: (_registry: unknown, target: { input: { refName: string } }) =>
          Effect.succeed({ refName: target.input.refName }),
      } as never,
    },
  };
});

import { act, render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useRightPanelStore } from "../../rightPanelStore";
import { PopoverCreateHandle } from "../ui/popover";
import { ChatCanvas } from "./ChatCanvas";
import { ChatCanvasContext, useChatCanvas } from "./ChatCanvasContext";
import { createChatCanvasStore, type ChatCanvasStore } from "./canvasStore";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
import { ThreadDetailsPanel } from "./ThreadDetailsPanel";

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};
const container = { width: 1200, height: 800 };
const placement = { x: 908, y: 0, right: 12, width: 280, height: 400 } as const;

function setup(input: {
  workspaceRoot: string;
  folder: string;
  pullRequests?: ThreadPullRequestLink[];
  issues?: ThreadIssueLink[];
  configLoaded?: boolean;
  hasServerThread?: boolean;
  repo?: { currentBranch: string; refs: readonly VcsRef[] };
  workingTree?: { insertions: number; deletions: number };
  dark?: boolean;
  draftId?: DraftId;
}) {
  const wasDark = document.documentElement.classList.contains("dark");
  if (input.dark) document.documentElement.classList.add("dark");
  state.configLoaded = input.configLoaded ?? true;
  if (state.configAtom === null) {
    state.configAtom = Atom.make<unknown>(undefined);
  }
  appAtomRegistry.set(
    state.configAtom as Atom.Writable<unknown>,
    state.configLoaded
      ? {
          scratchWorkspaceRoot: SCRATCH_ROOT,
          environment: { capabilities: { pullRequests: true } },
          settings: {},
        }
      : undefined,
  );
  state.workspaceRoot = input.workspaceRoot;
  state.folder = input.folder;
  state.pullRequests = input.pullRequests ?? [];
  state.issues = input.issues ?? [];
  state.hasServerThread = input.hasServerThread ?? true;
  state.statusAtom = input.repo
    ? Atom.make(
        AsyncResult.success({
          isRepo: true,
          hasPrimaryRemote: true,
          isDefaultRef: false,
          refName: input.repo.currentBranch,
          hasWorkingTreeChanges: input.workingTree !== undefined,
          workingTree: {
            rootPath: input.workspaceRoot,
            files: [],
            insertions: input.workingTree?.insertions ?? 0,
            deletions: input.workingTree?.deletions ?? 0,
          },
          hasUpstream: false,
          aheadCount: 0,
          behindCount: 0,
          aheadOfDefaultCount: 0,
          pr: null,
        }),
      )
    : null;
  state.refsAtom = input.repo
    ? Atom.make(
        AsyncResult.success({
          refs: input.repo.refs,
          isRepo: true,
          hasPrimaryRemote: true,
          nextCursor: null,
          totalCount: input.repo.refs.length,
        }),
      )
    : null;
  useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    [Symbol.dispose]: () => {
      state.projection = null;
      state.providersAtom = null;
      vi.useRealTimers();
      if (input.dark) document.documentElement.classList.toggle("dark", wasDark);
      if (input.draftId) useComposerDraftStore.getState().clearDraftThread(input.draftId);
      anchor.remove();
    },
  };
}

const machines = (["This Mac", "Server"] as const).map((label, index) => ({
  environmentId: EnvironmentId.make(index === 0 ? "environment" : "other"),
  projectId: ProjectId.make("project"),
  label,
  isPrimary: index === 0,
  machine: "server" as const,
}));

function Panel({
  fixture,
  draftId,
  draftEnvMode,
  worktreePath,
  isGitRepo = false,
  offersWorkspaceModes = false,
  forceNewWorktree = false,
  onMachines = false,
  withScripts = false,
  threadUsage,
  usageAccount = null,
  canvas,
}: {
  fixture: ReturnType<typeof setup>;
  draftId?: DraftId;
  /** Renders an unsent draft in this mode instead of a started thread. */
  draftEnvMode?: "local" | "worktree";
  worktreePath?: string | null;
  isGitRepo?: boolean;
  offersWorkspaceModes?: boolean;
  forceNewWorktree?: boolean;
  onMachines?: boolean;
  withScripts?: boolean;
  threadUsage?: ComponentProps<typeof ThreadDetailsPanel>["threadUsage"];
  usageAccount?: ProviderInstanceId | null;
  /** Lays the panel out on a real canvas of this width instead of the fixed placement. */
  canvas?: { store: ChatCanvasStore; width: number };
}) {
  const noop = () => {};
  const scriptResult = async () => ({ ok: true }) as never;
  const panel = (
    <ThreadDetailsPanel
      anchor={fixture.anchor}
      handle={fixture.handle}
      environmentId={threadRef.environmentId}
      threadId={threadRef.threadId}
      projectId={ProjectId.make("project")}
      {...(draftId ? { draftId } : {})}
      composerDraftTarget={draftId ?? threadRef}
      worktreePath={
        worktreePath !== undefined ? worktreePath : draftEnvMode === undefined ? state.folder : null
      }
      isServerThread={draftEnvMode === undefined}
      activeProjectName={state.workspaceRoot === SCRATCH_ROOT ? "No project" : "plain"}
      activeProjectScripts={withScripts ? [] : undefined}
      preferredScriptId={null}
      keybindings={[]}
      availableEditors={[]}
      showOpenInPicker={false}
      openInShortcutEnabled={false}
      gitCwd={state.folder}
      workspaceMutationId={null}
      isGitRepo={isGitRepo}
      offersWorkspaceModes={offersWorkspaceModes}
      forceNewWorktree={forceNewWorktree}
      envLocked={draftEnvMode === undefined}
      availableEnvironments={onMachines ? machines : []}
      {...(onMachines ? { onEnvironmentChange: noop } : {})}
      onEnvModeChange={noop}
      envMode={draftEnvMode ?? "local"}
      startFromOrigin={false}
      onStartFromOriginChange={noop}
      onComposerFocusRequest={noop}
      onRunProjectScript={noop}
      onAddProjectScript={scriptResult}
      onUpdateProjectScript={scriptResult}
      onDeleteProjectScript={scriptResult}
      threadUsage={threadUsage ?? null}
      usage={{ providerInstanceId: usageAccount, model: null, sources: [], contextWindow: null }}
      taskList={null}
    />
  );
  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      {canvas ? (
        <div
          data-testid="canvas"
          className="flex bg-background"
          style={{ width: canvas.width, height: 900 }}
        >
          <ChatCanvas
            store={canvas.store}
            rightPanelOpen={false}
            threadRef={threadRef}
            preview={null}
            composerOverlayElement={null}
          >
            <ChatColumn />
            {panel}
          </ChatCanvas>
        </div>
      ) : (
        <ChatCanvasContext
          value={{
            container,
            lane: { padding: 48, minChatWidth: 640 },
            layout: resolveChatCanvasLayout({ container, preview: null }),
            previewKey: null,
            measureDetailsCard: noop,
            detailsCardTopInset: 0,
            preferredDetailsCard: placement,
            detailsCardPlacement: state.projection ? { ...placement, height: 720 } : placement,
            usageCardPlacement: null,
          }}
        >
          {panel}
        </ChatCanvasContext>
      )}
    </RegistryContext.Provider>
  );
}

/** Stands in for the messages, exactly where the canvas lays the chat out. */
function ChatColumn() {
  const chat = useChatCanvas()?.layout.chat;
  return (
    <div
      data-testid="chat"
      className="absolute inset-y-0 bg-muted"
      style={{ left: chat?.left, width: chat?.width }}
    />
  );
}

it("shows usage left of the chat, toggled with thread details, and in them when narrow", async () => {
  await page.viewport(1664, 940);
  using fixture = setup({ workspaceRoot: "/work/repo", folder: "/work/repo", dark: true });
  const turn = (ordinal: number, prompt: string | null, percent: number | null) => ({
    runId: RunId.make(`run-${ordinal}`),
    ordinal,
    messageId: MessageId.make(`message-${ordinal}`),
    prompt,
    models: ["claude-opus-5-6"],
    startedAt: `2026-12-21T14:0${ordinal}:00.000Z`,
    completedAt: `2026-12-21T14:0${ordinal}:42.000Z`,
    tokens:
      percent === null
        ? null
        : {
            status: "complete" as const,
            inputTokens: percent * 100_000,
            cachedInputTokens: percent * 90_000,
            cacheCreationTokens: 0,
            outputTokens: percent * 1000,
            reasoningTokens: 0,
            totalTokens: percent * 101_000,
          },
    shares: percent === null ? [] : [{ windowId: "session", percent }],
  });
  const turns = [
    turn(5, "Show more detail for each turn", 7),
    turn(4, null, null),
    turn(3, "Move the **usage panel** to the left of the chat", 12),
    turn(2, "Find where token usage is drawn", 2),
  ];
  state.limitSharesAtom = Atom.make(
    AsyncResult.success<ThreadLimitShares>({
      neededPercentagePoints: 3,
      lookbackDays: 14,
      accounts: [
        {
          providerInstanceId: ProviderInstanceId.make("codex"),
          plan: "Claude Max Subscription",
          model: "claude-opus-5-6",
          windows: [
            {
              id: "session",
              label: "5 hour",
              kind: "session",
              observedPercentagePoints: 28,
              share: {
                threadPercent: 21,
                averageTurnPercent: 7,
                tokensPerPercent: { mixed: 2.4e6, cached: 5e6, newInput: 125e3, output: 5e4 },
              },
            },
            {
              id: "weekly",
              label: "Weekly",
              kind: "weekly",
              observedPercentagePoints: 1,
              share: null,
            },
          ],
          turns,
          older: { finishedTurns: 1, countedTurns: 0, tokens: null },
        },
      ],
    }),
  );
  const account = ProviderInstanceId.make("codex");
  const checkedAt = "2026-12-21T15:00:00.000Z";
  vi.setSystemTime(checkedAt);
  state.providersAtom = Atom.make<ReadonlyArray<ServerProvider>>([
    {
      instanceId: account,
      driver: ProviderDriverKind.make("codex"),
      displayName: "Work",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "Session",
            usedPercent: 24,
            windowDurationMins: 300,
            resetsAt: "2026-12-21T18:10:00.000Z",
          },
          {
            id: "secondary",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 70,
            windowDurationMins: 10_080,
            resetsAt: "2026-12-24T13:00:00.000Z",
          },
        ],
      },
    },
  ]);
  const onShowMessage = vi.fn();
  const threadUsage = {
    runs: turns.map(({ runId, completedAt }) => ({
      id: runId,
      completedAt: DateTime.makeUnsafe(completedAt),
    })),
    threadTokens: { ...turns[0]!.tokens!, totalTokens: 9e6 },
    onShowMessage,
  };
  const store = createChatCanvasStore();
  const capture = async (name: string) => {
    if (import.meta.env.VITE_THREAD_USAGE_SCREENSHOTS !== "1") return;
    await document.fonts.ready;
    await page.screenshot({
      element: page.getByTestId("canvas"),
      path: `__screenshots__/usage-${name}.png`,
      animations: "disabled",
    });
  };
  const panel = (width: number) => (
    <Panel
      fixture={fixture}
      onMachines
      withScripts
      threadUsage={threadUsage}
      usageAccount={account}
      canvas={{ store, width }}
    />
  );
  await using screen = await render(panel(1664));
  const details = page.getByRole("region", { name: "Thread details", exact: true });
  const card = page.getByRole("region", { name: "Thread usage", exact: true }).first();
  const total = card.getByText("~21%", { exact: true });

  await expect.element(total).toBeVisible();
  const [cardBox, chatBox, detailsBox] = [card, page.getByTestId("chat"), details].map((locator) =>
    locator.element().getBoundingClientRect(),
  );
  expect(cardBox!.right).toBeLessThan(chatBox!.left);
  expect(chatBox!.right).toBeLessThan(detailsBox!.left);
  // The whole account's limits follow right under this thread's share of them.
  const weekly = page.getByRole("link", { name: /^Weekly: 30% left/ });
  await expect.element(weekly).toBeVisible();
  const weeklyBox = weekly.element().getBoundingClientRect();
  expect(weeklyBox.top).toBeGreaterThan(cardBox!.bottom);
  expect(weeklyBox.right).toBeLessThan(chatBox!.left);
  await expect.element(details.getByText("Add project script")).not.toBeInTheDocument();
  await expect.element(card.getByText("3 of 5 turns counted")).toBeVisible();
  await expect.element(card.getByText("tokens = 1%")).toBeVisible();

  // Bars start at the oldest counted turn; one in between without a count keeps its place.
  await expect.element(card.getByRole("button", { name: /^Turn / })).toHaveLength(4);
  await expect.element(card.getByRole("button", { name: "Turn 4: Unavailable" })).toBeVisible();
  await capture("left");
  const biggest = card.getByRole("button", { name: "Turn 3: 12%" });
  await biggest.hover();
  await expect
    .element(page.getByText("Move the usage panel to the left of the chat"))
    .toBeVisible();
  await capture("left-hover");
  await biggest.click();
  expect(onShowMessage).toHaveBeenCalledWith("message-3");

  await card.getByText("tokens", { exact: true }).hover();
  await expect.element(page.getByText("Whole thread")).toBeVisible();
  await total.hover();
  await expect.element(page.getByText(/Estimated from 28% of use/)).toBeVisible();
  await card.getByText("of the week").hover();
  await expect
    .element(page.getByText("Weekly needs 3% of use to estimate, 1% so far"))
    .toBeVisible();

  // One toggle opens and closes both cards.
  await act(() => useRightPanelStore.getState().setThreadPanelOpen(threadRef, "inline", false));
  await expect.element(details).not.toBeInTheDocument();
  await expect.element(total).not.toBeInTheDocument();
  await expect.element(weekly).not.toBeInTheDocument();
  await act(() => useRightPanelStore.getState().setThreadPanelOpen(threadRef, "inline", true));
  await expect.element(total).toBeVisible();

  // Without room beside the chat, usage moves into the details card instead of covering it.
  await screen.rerender(panel(1200));
  await expect.element(page.getByText("~21%", { exact: true })).toHaveLength(1);
  await expect.element(details.getByText("~21%", { exact: true })).toBeVisible();
  await expect.element(details.getByText("30% left")).toBeVisible();
  await capture("narrow");
});

it("updates the draft base branch instead of checking out a previous worktree when forceNewWorktree is set", async () => {
  const worktreePath = "/work/repo/.t3/worktrees/prev";
  const draftId = DraftId.make("multi-model-draft");
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: worktreePath,
    hasServerThread: false,
    repo: {
      currentBranch: "t3/previous",
      refs: [
        { name: "t3/previous", current: true, isDefault: false, worktreePath },
        { name: "feature", current: false, isDefault: false, worktreePath: null },
        { name: "main", current: false, isDefault: true, worktreePath: "/work/repo" },
      ],
    },
    draftId,
  });
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(
    scopeProjectRef(threadRef.environmentId, ProjectId.make("project")),
    draftId,
  );
  store.setDraftThreadContext(draftId, {
    branch: "t3/previous",
    worktreePath,
    envMode: "worktree",
  });

  await using _screen = await render(
    <Panel
      fixture={fixture}
      draftId={draftId}
      draftEnvMode="worktree"
      worktreePath={worktreePath}
      isGitRepo
      offersWorkspaceModes
      forceNewWorktree
    />,
  );

  const branchTrigger = page.getByRole("combobox", { name: /^Branch:/ });
  await expect.element(branchTrigger).toHaveAccessibleName("Branch: From t3/previous");
  await branchTrigger.click();
  await page.getByRole("option", { name: "feature", exact: true }).click();

  await expect.element(branchTrigger).toHaveAccessibleName("Branch: From feature");
  expect(useComposerDraftStore.getState().getDraftSession(draftId)).toMatchObject({
    branch: "feature",
    worktreePath: null,
    envMode: "worktree",
  });
});

it("names the Changes row's line counts in words for screen readers", async () => {
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: "/work/repo",
    repo: {
      currentBranch: "feature",
      refs: [{ name: "feature", current: true, isDefault: false, worktreePath: "/work/repo" }],
    },
    workingTree: { insertions: 84, deletions: 2 },
  });

  await using _screen = await render(<Panel fixture={fixture} isGitRepo />);

  const changes = page.getByRole("button", { name: /^Changes/ });
  await expect.element(changes).toHaveAccessibleName(/84 additions, 2 deletions/);
});

it("lists a linked issue when the project root is not a repository", async () => {
  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
    issues: [
      decodeIssueLink({
        tracker: "jira",
        host: "example.atlassian.net",
        scope: "PROJ",
        key: "PROJ-7",
        projectId: "project",
        url: "https://example.atlassian.net/browse/PROJ-7",
        source: "agent",
        linkedAt: "2026-12-10T00:00:00.000Z",
        displayKey: "PROJ-7",
        title: "Linked from a plain folder",
      }),
    ],
  });

  await using _screen = await render(<Panel fixture={fixture} />);

  await expect
    .element(page.getByRole("link", { name: "Issue PROJ-7: Linked from a plain folder" }))
    .toBeInTheDocument();
});
