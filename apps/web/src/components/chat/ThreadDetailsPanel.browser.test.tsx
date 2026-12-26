import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { minuteTick } from "@t3tools/client-runtime/clock";
import { deriveLatestContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import {
  AuthDiagnosticsReadScope,
  AuthSourceControlWriteScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  NodeId,
  PlanId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { VcsRef } from "@t3tools/contracts/git";
import { ThreadIssueLink } from "@t3tools/contracts/issue";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import type { ThreadSpend } from "@t3tools/contracts/usage";
import type { ThreadWorkflowSummary } from "@t3tools/contracts/workflow";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import "~/index.css";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import type { ThreadDetailsUsageInput } from "./ThreadDetailsUsage";
import type { TaskListPlan } from "../../session-logic";

const decodeIssueLink = Schema.decodeUnknownSync(ThreadIssueLink);
const SCRATCH_ROOT = "/home/user/.t3/scratch";

const state = vi.hoisted(() => ({
  workspaceRoot: "",
  folder: "",
  pullRequests: [] as unknown[],
  issues: [] as unknown[],
  configLoaded: true,
  hasServerThread: true,
  statusAtom: null as unknown,
  refsAtom: null as unknown,
  refreshLimits: vi.fn(),
  spend: null as ThreadSpend | null,
  spendRequest: vi.fn(),
  runningSubagentCount: 0,
  commitHook: Promise.withResolvers<{ createdBranch?: string }>(),
}));

vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      threadSpend: ((target: unknown) => {
        state.spendRequest(target);
        return Atom.make(AsyncResult.success(state.spend));
      }) as never,
      refreshProviders: { ...actual.serverEnvironment.refreshProviders, run: state.refreshLimits },
    },
  };
});
vi.mock(import("~/state/presentation"), async (original) => {
  const actual = await original();
  const connected = Atom.make("connected" as const);
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      connectionPhaseAtom: (() => connected) as never,
    },
  };
});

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
    useProjectFileQuery: ((
      _environmentId: unknown,
      _cwd: string,
      relativePath: string | null,
      enabled = true,
    ) => {
      const contents = useSyncExternalStore(
        (listener) => {
          if (!enabled) return () => {};
          t3File.listeners.add(listener);
          return () => t3File.listeners.delete(listener);
        },
        () => (enabled ? t3File.cached : ""),
      );
      const refresh = () => {
        if (!enabled) return;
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
          runningSubagentCount: state.runningSubagentCount,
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
    useQuietThreadShell: threadShell as never,
    readThreadShell: threadShell as never,
    useServerConfigs: (() =>
      new Map(
        state.configLoaded
          ? [
              [
                EnvironmentId.make("environment"),
                {
                  scratchWorkspaceRoot: SCRATCH_ROOT,
                  settings: {
                    providerInstances: {
                      work: {
                        driver: "codex",
                        config: { setupMode: "managed" },
                        usageAccess: "allowed",
                      },
                      personal: {
                        driver: "codex",
                        config: { setupMode: "managed" },
                        usageAccess: "denied",
                      },
                    },
                  },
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
    useEnvironmentScope: (_environmentId, scope) =>
      scope === AuthDiagnosticsReadScope
        ? state.spend !== null
        : scope === AuthSourceControlWriteScope,
    readEnvironmentScope: (_environmentId, scope) =>
      scope === AuthDiagnosticsReadScope
        ? state.spend !== null
        : scope === AuthSourceControlWriteScope,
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
    // Every commit waits for the hook, which rejects it.
    vcsActionManager: {
      ...actual.vcsActionManager,
      runStackedAction: () => ({
        label: "commit",
        run: (_registry, input) =>
          Effect.promise(() => state.commitHook.promise).pipe(
            Effect.tap((created) =>
              Effect.sync(() =>
                input.onProgress?.({
                  actionId: input.actionId,
                  cwd: state.folder,
                  action: input.action,
                  kind: "action_failed",
                  phase: "commit",
                  message: "Rejected by hook",
                  ...created,
                }),
              ),
            ),
            Effect.andThen(Effect.fail("Rejected by hook")),
          ),
      }),
    },
  };
});

import { act, render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { useRightPanelStore } from "../../rightPanelStore";
import { vcsEnvironment } from "../../state/vcs";
import { GitActionsControl } from "../GitActionsControl";
import { PopoverCreateHandle } from "../ui/popover";
import { toastManager } from "../ui/toast";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { ThreadDetailsPanel } from "./ThreadDetailsPanel";
import { ThreadDetailsContext } from "./ThreadDetailsUsage";

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};

function setup(input: {
  workspaceRoot: string;
  folder: string;
  pullRequests?: ThreadPullRequestLink[];
  issues?: ThreadIssueLink[];
  configLoaded?: boolean;
  hasServerThread?: boolean;
  runningSubagentCount?: number;
  repo?: { currentBranch: string; refs: readonly VcsRef[] };
  workingTree?: { insertions: number; deletions: number; files?: readonly string[] };
  draftId?: DraftId;
}) {
  state.configLoaded = input.configLoaded ?? true;
  state.spend = null;
  state.spendRequest.mockClear();
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  state.refreshLimits.mockReset().mockReturnValue(Effect.succeed({ providers: [] }));
  state.workspaceRoot = input.workspaceRoot;
  state.folder = input.folder;
  state.pullRequests = input.pullRequests ?? [];
  state.issues = input.issues ?? [];
  state.hasServerThread = input.hasServerThread ?? true;
  state.runningSubagentCount = input.runningSubagentCount ?? 0;
  const gitStatus = input.repo
    ? {
        isRepo: true,
        hasPrimaryRemote: true,
        isDefaultRef: false,
        refName: input.repo.currentBranch,
        hasWorkingTreeChanges: input.workingTree !== undefined,
        workingTree: {
          rootPath: input.workspaceRoot,
          files: (input.workingTree?.files ?? []).map((path) => ({
            path,
            insertions: 1,
            deletions: 0,
          })),
          insertions: input.workingTree?.insertions ?? 0,
          deletions: input.workingTree?.deletions ?? 0,
        },
        hasUpstream: false,
        aheadCount: 0,
        behindCount: 0,
        aheadOfDefaultCount: 0,
        pr: null,
      }
    : null;
  state.statusAtom = gitStatus && Atom.make(AsyncResult.success(gitStatus));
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
  state.commitHook = Promise.withResolvers();
  useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    gitStatusAtom: vcsEnvironment.status({
      environmentId: threadRef.environmentId,
      input: { cwd: input.folder },
    }),
    pullRequestNumber: input.pullRequests?.[0]?.number,
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    [Symbol.dispose]: () => {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
      useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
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
  withEditor = false,
  onOpenChanges,
  taskList = null,
  workflowSummary,
  usage = {
    providerInstanceId: null,
    providers: [],
    sources: [],
    model: null,
    contextWindow: null,
  },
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
  withEditor?: boolean;
  onOpenChanges?: () => void;
  taskList?: TaskListPlan | null;
  workflowSummary?: ThreadWorkflowSummary;
  usage?: ThreadDetailsUsageInput;
}) {
  const noop = () => {};
  const scriptResult = async () => ({ ok: true }) as never;
  return (
    <div className="flex min-h-screen w-full flex-col justify-end bg-background text-foreground">
      <ThreadDetailsPanel
        anchor={fixture.anchor}
        handle={fixture.handle}
        environmentId={threadRef.environmentId}
        threadId={threadRef.threadId}
        projectId={ProjectId.make("project")}
        {...(draftId ? { draftId } : {})}
        composerDraftTarget={draftId ?? threadRef}
        worktreePath={
          worktreePath !== undefined
            ? worktreePath
            : draftEnvMode === undefined
              ? state.folder
              : null
        }
        isServerThread={draftEnvMode === undefined}
        activeProjectName={state.workspaceRoot === SCRATCH_ROOT ? "No project" : "plain"}
        activeProjectScripts={withScripts ? [] : undefined}
        preferredScriptId={null}
        keybindings={[]}
        availableEditors={withEditor ? ["vscode"] : []}
        showOpenInPicker={withEditor}
        openInShortcutEnabled={false}
        gitCwd={state.folder}
        workspaceMutationId={null}
        isGitRepo={isGitRepo}
        gitStatusAtom={fixture.gitStatusAtom}
        {...(fixture.pullRequestNumber ? { pullRequestNumber: fixture.pullRequestNumber } : {})}
        runningSubagentCount={state.runningSubagentCount}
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
        {...(onOpenChanges ? { onOpenChanges } : {})}
        onRunProjectScript={noop}
        onAddProjectScript={scriptResult}
        onUpdateProjectScript={scriptResult}
        onDeleteProjectScript={scriptResult}
        usage={usage}
        taskList={taskList}
        workflowSummary={workflowSummary ?? null}
      />
    </div>
  );
}

function getStatusBar() {
  const bar = document.querySelector<HTMLElement>("[data-thread-status-bar]");
  if (!bar) throw new Error("Expected [data-thread-status-bar] to be rendered");
  return bar;
}

function getDetailsTrigger(bar: HTMLElement) {
  const trigger = bar.querySelector<HTMLButtonElement>("button[data-thread-status-details]");
  if (!trigger) throw new Error("Missing thread details button");
  return trigger;
}

async function openStatusDetails() {
  await userEvent.click(getDetailsTrigger(getStatusBar()));
  const dialog = page.getByRole("dialog", { name: "Thread details" });
  await expect.element(dialog).toBeVisible();
  return dialog;
}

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

  const dialog = await openStatusDetails();
  const branchTrigger = dialog.getByRole("combobox", { name: /^Branch:/ });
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

it("shows local subscription cost and quota for each thread period without charging missing data", async () => {
  using fixture = setup({ workspaceRoot: "/work/repo", folder: "/work/repo" });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    usageUsdToIdrRate: 18900,
    usageSubscriptionPricesUsd: { codex: 200 },
    threadDetailsItems: {},
  });
  const weekly = { provider: "codex", window: "weekly", monthlyUsd: 20, percent: 8.75 } as const;
  state.spend = {
    total: { partial: true, shares: [weekly] },
    today: { partial: false, shares: [] },
    threeDays: {
      partial: true,
      shares: [{ provider: "claude", monthlyUsd: null, window: "monthly", percent: 0.5 }],
    },
    sevenDays: {
      partial: false,
      shares: [
        { ...weekly, percent: 4 },
        { provider: "claude", monthlyUsd: 100, window: "monthly", percent: 1 },
      ],
    },
  };
  await using screen = await render(<Panel fixture={fixture} />);
  await expect.element(page.elementLocator(getStatusBar())).toBeVisible();
  expect(state.spendRequest).not.toHaveBeenCalled();
  await expect.element(page.getByRole("region", { name: "Thread spend" })).not.toBeInTheDocument();

  const dialog = await openStatusDetails();
  const section = page.getByRole("region", { name: "Thread spend" });
  await expect.element(section.getByText(/82\.688/)).toBeVisible();
  await expect.element(section.getByText("8.75% weekly")).toBeVisible();
  await expect.element(section.getByText("Partial")).toBeVisible();
  expect(state.spendRequest).toHaveBeenCalledWith({
    environmentId: threadRef.environmentId,
    input: {
      threadId: threadRef.threadId,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
  });
  await page.screenshot({
    path: "../../../../../tmp/thread-spend.png",
    element: section.element(),
  });
  await section.getByText("Today").click();
  await expect.element(section.getByText("No recorded quota changes")).toBeVisible();
  await section.getByText("3 days").click();
  await expect.element(section.getByText("Price unavailable")).toBeVisible();
  await expect.element(section.getByText("0.5% monthly")).toBeVisible();
  await section.getByText("7 days").click();
  await expect.element(section.getByText(/56\.700/)).toBeVisible();
  await expect.element(section.getByText("1% monthly")).toBeVisible();
  await section.getByText("Total").click();
  await expect.element(section.getByText(/82\.688/)).toBeVisible();
  await screen.rerender(<Panel fixture={fixture} draftId={DraftId.make("draft")} />);
  await expect.element(dialog).toBeVisible();
  await expect.element(section).not.toBeInTheDocument();
});

it("loads the permitted local CLI on first open and keeps selected Codex accounts separate", async () => {
  const checkedAt = "2030-12-07T08:00:00Z";
  using clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(checkedAt));
  using minute = vi.spyOn(minuteTick, "getSnapshot").mockReturnValue("2030-12-07T08:00");
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: "/work/repo",
    repo: { currentBranch: "main", refs: [] },
  });
  await using viewport = new AsyncDisposableStack();
  const { innerWidth, innerHeight } = window;
  viewport.defer(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(1100, 720);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    usageLimitsShowUsed: false,
    threadDetailsItems: { usage: true, context: true },
  });
  const work: ServerProvider = {
    instanceId: ProviderInstanceId.make("work"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "ChatGPT Work",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", subscriptionSharing: true, email: "work@example.test" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [],
      unavailable: { reason: "unsupported", message: "Track usage in ChatGPT." },
      externalUsage: { label: "ChatGPT usage", url: CHATGPT_USAGE_URL },
    },
  };
  const weekly = {
    id: "secondary",
    kind: "weekly",
    label: "Weekly",
    usedPercent: 17,
    resetsAt: "2030-12-07T10:00:00Z",
  } as const;
  const cli: UsageLimitSourceSnapshot = {
    id: UsageLimitSourceId.make("codex-cli-"),
    kind: "codexCli",
    label: "Codex CLI",
    checkedAt,
    accounts: [],
    quotaAccounts: [{ id: "cli@example.test", label: "cli@example.test · Pro", windows: [weekly] }],
  };
  const native: ServerProvider = {
    ...work,
    instanceId: ProviderInstanceId.make("native"),
    displayName: "Codex",
    auth: { status: "authenticated", email: "native@example.test", label: "Pro" },
    usageLimits: {
      checkedAt,
      windows: [
        { ...weekly, usedPercent: 30 },
        { id: "primary", kind: "session", label: "Session", usedPercent: 8 },
      ],
    },
  };
  const personal = { ...work, instanceId: ProviderInstanceId.make("personal") };
  const antigravity: ServerProvider = {
    ...native,
    instanceId: ProviderInstanceId.make("agy"),
    displayName: "Antigravity",
    driver: ProviderDriverKind.make("antigravity"),
    usageLimits: {
      checkedAt,
      windows: [{ ...weekly, id: "gemini-weekly", label: "Gemini weekly", usedPercent: 22 }],
    },
  };
  const contextWindow = deriveLatestContextWindowSnapshot([], {
    usedTokens: 3000,
    maxTokens: 10000,
    updatedAt: checkedAt,
  });
  const panel = (
    provider: ServerProvider,
    sources: readonly UsageLimitSourceSnapshot[],
    model: string | null = null,
  ) => (
    <Panel
      fixture={fixture}
      withScripts
      isGitRepo
      usage={{
        providerInstanceId: provider.instanceId,
        model,
        providers: [
          provider,
          ...[work, personal, native, antigravity].filter(
            (entry) => entry.instanceId !== provider.instanceId,
          ),
        ],
        sources,
        contextWindow,
      }}
    />
  );
  for (const provider of [native, antigravity]) {
    const key = `t3code:thread-details:collapsed-limits:${JSON.stringify([threadRef.environmentId, provider.instanceId])}`;
    const saved = localStorage.getItem(key);
    localStorage.removeItem(key);
    viewport.defer(() => {
      if (saved === null) localStorage.removeItem(key);
      else localStorage.setItem(key, saved);
    });
  }
  await using screen = await render(panel(work, []));
  await expect.element(page.elementLocator(getStatusBar())).toBeVisible();
  const limits = () =>
    getStatusBar().querySelector<HTMLElement>('[data-thread-status-item="limits"]')!;
  expect(limits().innerText).toContain("Limits unavailable");
  expect(state.refreshLimits).not.toHaveBeenCalled();
  expect(state.spendRequest).not.toHaveBeenCalled();
  expect(t3File.listeners.size).toBe(0);
  const card = await openStatusDetails();
  expect(t3File.listeners.size).toBeGreaterThan(0);
  await expect.element(card.getByRole("combobox", { name: /^Branch:/ })).toBeVisible();
  await expect.element(card.getByText("Context", { exact: true })).toBeVisible();
  expect(state.spendRequest).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(state.refreshLimits).toHaveBeenCalledOnce());
  expect(state.refreshLimits.mock.calls[0]?.[1]).toEqual({
    environmentId: threadRef.environmentId,
    input: { limitsOnly: true, fresh: false },
  });
  await screen.rerender(panel(work, [cli]));
  expect(limits().innerText).toContain("Limits unavailable");
  expect(limits().innerText).not.toContain("83%");
  const cliMeter = card.getByRole("link", { name: "Weekly: 83% left" });
  await expect.element(cliMeter).toBeVisible();
  await expect.element(cliMeter).toHaveAccessibleDescription(/cli@example.test.*Resets in 2h/);
  const track = cliMeter.element().querySelector(':scope > span[aria-hidden="true"]')!;
  expect(
    track.firstElementChild!.getBoundingClientRect().width / track.getBoundingClientRect().width,
  ).toBeCloseTo(0.83, 2);
  await expect.element(card.getByText("Codex CLI", { exact: true })).toBeVisible();
  await expect.element(card.getByRole("button", { name: "Manage usage" })).toBeVisible();
  await expect
    .element(card.getByRole("button", { name: "Manage usage" }))
    .toHaveAccessibleDescription(/work@example.test.*Track usage in ChatGPT/);
  expect(card.getByRole("link", { name: /% left/ }).all()).toHaveLength(1);
  await page.screenshot({
    path: "../../../../../tmp/thread-codex-managed.png",
    element: card.element(),
  });
  const sameLogin = {
    ...cli,
    quotaAccounts: [{ id: "WORK@example.test", label: "Work", windows: [weekly] }],
  };
  await screen.rerender(panel(work, [sameLogin]));
  expect(limits().innerText).toContain("Codex CLI");
  expect(limits().innerText).toContain("83% left");
  expect(limits().innerText).toContain("2h 0m");
  await screen.rerender(
    panel({ ...work, auth: { ...work.auth, workspaceId: "team" } }, [sameLogin]),
  );
  expect(limits().innerText).toContain("Limits unavailable");
  await screen.rerender(panel(personal, [sameLogin]));
  expect(limits().innerText).toContain("Limits unavailable");
  expect(limits().innerText).not.toContain("83%");
  await expect.element(card.getByRole("button", { name: "Manage usage" })).toBeVisible();
  await expect.element(card.getByText("Codex CLI", { exact: true })).not.toBeInTheDocument();
  await screen.rerender(panel(native, [cli]));
  expect(limits().innerText).toContain("92% left");
  expect(limits().innerText).toContain("70% left");
  expect(limits().innerText).not.toContain("Codex CLI");
  await page.screenshot({
    path: "../../../../../tmp/thread-quota-wide.png",
    element: getStatusBar(),
  });
  await card.getByRole("button", { name: /Codex.*Weekly.*70%/ }).click();
  const session = card.getByRole("link", { name: "Session: 92% left" });
  await expect.element(session).toBeVisible();
  await expect.element(session).toHaveAccessibleDescription(/native@example.test/);
  await expect.element(card.getByRole("link", { name: "Weekly: 70% left" })).toBeVisible();
  expect(card.getByRole("link", { name: /% left/ }).all()).toHaveLength(2);
  await expect.element(card.getByText("Codex CLI", { exact: true })).not.toBeInTheDocument();
  await screen.rerender(panel(antigravity, [cli]));
  expect(limits().innerText).toContain("78% left");
  await card.getByRole("button", { name: /Antigravity.*Gemini weekly.*78%/ }).click();
  await expect.element(card.getByRole("link", { name: "Gemini weekly: 78% left" })).toBeVisible();
  expect(card.getByRole("link", { name: /% left/ }).all()).toHaveLength(1);
  await screen.rerender(
    panel(work, [{ ...cli, quotaAccounts: [], error: "No subscription limits reported." }]),
  );
  await expect.element(card.getByRole("link", { name: /% left/ })).not.toBeInTheDocument();
  expect(state.refreshLimits).toHaveBeenCalledOnce();
  clock.mockReturnValue(Date.parse("2030-12-07T08:06:00Z"));
  minute.mockReturnValue("2030-12-07T08:06");
  await act(() => useRightPanelStore.getState().setThreadPanelOpen(threadRef, "popover", false));
  await expect.element(card).not.toBeInTheDocument();
  await vi.waitFor(() => expect(t3File.listeners.size).toBe(0));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    usageLimitsShowUsed: true,
    threadDetailsItems: { usage: true, machineLoad: true },
  });
  await page.viewport(420, 720);
  await screen.rerender(panel(native, [cli]));
  expect(limits().innerText).toContain("30% used");
  expect(limits().innerText).toContain("1h 54m");
  expect(getStatusBar().scrollWidth).toBeLessThanOrEqual(getStatusBar().clientWidth);
  expect(limits().scrollWidth).toBeLessThanOrEqual(limits().clientWidth);
  await page.screenshot({
    path: "../../../../../tmp/thread-quota-narrow.png",
    element: getStatusBar(),
  });
  const later = { ...weekly, id: "later", usedPercent: 45, resetsAt: "2030-12-08T10:00:00Z" };
  const sooner = { ...weekly, id: "soon", usedPercent: 12, resetsAt: "2030-12-07T08:31:00Z" };
  await screen.rerender(
    panel({ ...native, usageLimits: { checkedAt, windows: [later, weekly, sooner] } }, []),
  );
  expect(limits().innerText).toContain("12% used");
  expect(limits().innerText).toContain("25m");
  expect(limits().innerText).not.toContain("45%");
  await page.screenshot({
    path: "../../../../../tmp/thread-quota-soonest.png",
    element: getStatusBar(),
  });
  await screen.rerender(
    panel(work, [
      {
        ...cli,
        kind: "http",
        quotaAccounts: [
          {
            id: "other",
            label: "Other",
            providerInstanceId: personal.instanceId,
            windows: [sooner],
          },
          {
            id: "work",
            label: "Work",
            providerInstanceId: work.instanceId,
            windows: [later, weekly],
          },
        ],
      },
    ]),
  );
  expect(limits().innerText).toContain("Work");
  expect(limits().innerText).toContain("17% used");
  expect(limits().innerText).toContain("1h 54m");
  await screen.rerender(panel(antigravity, [cli], "claude-opus"));
  expect(limits().innerText).toContain("Limits unavailable");
  await screen.rerender(panel(antigravity, [cli], "gemini-pro"));
  expect(limits().innerText).toContain("22% used");
  await screen.rerender(
    panel(
      {
        ...work,
        usageLimits: { checkedAt, windows: [weekly], needsUsageAccess: true },
      },
      [cli],
    ),
  );
  expect(limits().innerText).toContain("Allow usage access");
  expect(limits().innerText).not.toContain("17%");
  await screen.rerender(
    panel(
      {
        ...native,
        usageLimits: { checkedAt, windows: [{ ...weekly, resetsAt: checkedAt }] },
      },
      [cli],
    ),
  );
  expect(limits().innerText).toContain("Limits unavailable");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    threadDetailsItems: { usage: false },
  });
  await screen.rerender(panel(native, [cli]));
  expect(limits()).toBeNull();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    usageLimitsShowUsed: false,
    threadDetailsItems: { usage: true, context: true },
  });
  await page.viewport(1100, 720);
  await screen.rerender(panel(native, [cli]));
  await expect.element(page.elementLocator(limits())).toBeVisible();
  expect(state.refreshLimits).toHaveBeenCalledOnce();
  expect(state.spendRequest).not.toHaveBeenCalled();
  await page.screenshot({
    path: "../../../../../tmp/thread-quota-closed.png",
    element: getStatusBar(),
  });
  await page.viewport(864, 720);
  await screen.rerender(
    panel(
      {
        ...native,
        usageLimits: {
          checkedAt,
          windows: [
            { ...weekly, id: "primary", label: "Session", kind: "session", usedPercent: 8 },
            { ...weekly, resetsAt: "2030-12-12T13:00:00Z" },
          ],
        },
      },
      [cli],
    ),
  );
  expect(limits().innerText).toContain("5d 4h");
  expect(limits().scrollWidth).toBeLessThanOrEqual(limits().clientWidth + 1);
  expect(getStatusBar().scrollWidth).toBeLessThanOrEqual(getStatusBar().clientWidth + 1);
  await page.screenshot({
    path: "../../../../../tmp/thread-quota-desktop.png",
    element: getStatusBar(),
  });
  await page.viewport(1100, 720);
  await screen.rerender(panel(work, [cli]));
  await openStatusDetails();
  await expect.element(cliMeter).toBeVisible();
  await vi.waitFor(() => expect(state.refreshLimits).toHaveBeenCalledTimes(2));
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
  const dialog = await openStatusDetails();

  const changes = dialog.getByRole("button", { name: /^Changes/ });
  await expect.element(changes).toHaveAccessibleName(/84 additions, 2 deletions/);
});

it("keeps the message and left-out files of a commit that fails after you left the folder", async () => {
  const folder = "/work/failed-commit";
  const open = (currentBranch: string) =>
    setup({
      workspaceRoot: folder,
      folder,
      repo: { currentBranch, refs: [] },
      workingTree: { insertions: 2, deletions: 0, files: ["now.txt", "later.txt"] },
    });
  const openCommitDialog = async () => {
    await page.getByRole("button", { name: "Git action options" }).click();
    await page.getByRole("menuitem", { name: "Commit", exact: true }).click();
  };
  const gitActions = (
    <RegistryContext.Provider value={appAtomRegistry}>
      <GitActionsControl
        target={{ key: folder, cwd: folder, name: "repo" }}
        threadRef={threadRef}
      />
    </RegistryContext.Provider>
  );
  const message = page.getByPlaceholder("Leave empty to auto-generate");

  using _before = open("feature");
  await using screen = await render(gitActions);
  await openCommitDialog();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("checkbox", { name: "Include later.txt" }).click();
  await message.fill("Explain the change");
  await page.getByRole("button", { name: "Commit on new branch", exact: true }).click();
  await expect.element(message).not.toBeInTheDocument();

  using toast = vi.spyOn(toastManager, "add");
  const { commitHook } = state;
  await screen.unmount();
  commitHook.resolve({ createdBranch: "new" });
  await vi.waitFor(() => expect(toast).toHaveBeenCalled());

  using _after = open("new");
  await using _returned = await render(gitActions);
  await openCommitDialog();
  await expect.element(message).toHaveValue("Explain the change");
  await expect.element(page.getByText("Excluded", { exact: true })).toBeInTheDocument();

  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.element(message).not.toBeInTheDocument();
  await openCommitDialog();
  await expect.element(message).toHaveValue("");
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
  const dialog = await openStatusDetails();

  await expect
    .element(dialog.getByRole("link", { name: "Issue PROJ-7: Linked from a plain folder" }))
    .toBeInTheDocument();
});

it("keeps readable desktop controls within the viewport and secondary details in the popup", async () => {
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: "/work/repo",
    runningSubagentCount: 2,
    repo: {
      currentBranch: "feature/cart-total",
      refs: [
        { name: "feature/cart-total", current: true, isDefault: false, worktreePath: "/work/repo" },
        { name: "main", current: false, isDefault: true, worktreePath: "/work/repo" },
      ],
    },
    workingTree: { insertions: 128, deletions: 1 },
    pullRequests: [
      {
        host: "github.com",
        repository: "owner/repo",
        number: 59,
        url: "https://github.com/owner/repo/pull/59",
        source: "manual",
        linkedAt: "2026-12-10T00:00:00.000Z",
        snapshot: null,
        stack: null,
      },
    ],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    threadDetailsItems: { context: true, tasks: true, workflow: true, usage: true },
  });
  const contextWindow = deriveLatestContextWindowSnapshot([], {
    usedTokens: 82_000,
    maxTokens: 200_000,
    updatedAt: "2026-12-10T00:00:00.000Z",
  });
  const taskList: TaskListPlan = {
    id: PlanId.make("plan-1"),
    threadId: threadRef.threadId,
    runId: RunId.make("run-1"),
    nodeId: NodeId.make("node-1"),
    status: "active",
    kind: "todo_list",
    steps: [
      { id: "step-1", text: "Wire bottom status bar", status: "running" },
      { id: "step-2", text: "Verify narrow layout", status: "pending" },
    ],
  };
  await using viewport = new AsyncDisposableStack();
  const { innerWidth, innerHeight } = window;
  viewport.defer(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(1280, 800);

  const omp: ServerProvider = {
    instanceId: ProviderInstanceId.make("omp"),
    driver: ProviderDriverKind.make("acp"),
    displayName: "OMP",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-10T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
  await using screen = await render(
    <Panel
      fixture={fixture}
      isGitRepo
      offersWorkspaceModes
      onMachines
      withScripts
      withEditor
      taskList={taskList}
      workflowSummary={{
        stage: "PROVE",
        interruptedStage: null,
        auto: true,
        repairRound: 1,
        currentTask: "Verify narrow layout",
        ownerRunId: taskList.runId,
        planOnly: false,
        workerCounts: { active: 2, completed: 0, blocked: 0, total: 2 },
        openCheckCount: 1,
        passedCheckCount: 2,
        totalCheckCount: 3,
        openCheck: null,
        blocker: null,
        updatedAt: omp.checkedAt,
      }}
      usage={{
        providerInstanceId: omp.instanceId,
        providers: [
          omp,
          {
            ...omp,
            instanceId: ProviderInstanceId.make("other"),
            displayName: "Codex",
            driver: ProviderDriverKind.make("codex"),
            usageLimits: {
              checkedAt: omp.checkedAt,
              windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 17 }],
            },
          },
        ],
        sources: [],
        model: null,
        contextWindow,
      }}
    />,
  );

  const bar = getStatusBar();
  await expect.element(page.elementLocator(bar)).toHaveAccessibleName("Thread details");
  expect(document.querySelector("[data-thread-details-panel]")).toBeNull();
  expect(bar.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  expect(parseFloat(getComputedStyle(bar).fontSize)).toBeGreaterThanOrEqual(16);
  expect(getDetailsTrigger(bar).getBoundingClientRect().height).toBeGreaterThanOrEqual(36);
  expect(bar.querySelector('[data-thread-status-item="machine"]')).toBeVisible();
  expect(bar.querySelector('[data-thread-status-item="agents"]')).toBeVisible();
  expect(bar.innerText).toContain("feature/cart-total");
  expect(bar.innerText).toContain("+128");
  expect(bar.innerText).toContain("#59");
  expect(bar.innerText).toContain("41%");
  const tasks = bar.querySelector<HTMLElement>('[data-thread-status-item="tasks"]');
  expect(tasks).toBeVisible();
  await page.screenshot({ path: "../../../../../tmp/thread-status-wide.png", element: bar });

  for (const width of [1280, 883, 760, 420, 360]) {
    await page.viewport(width, 800);
    expect(bar.innerText).toContain("OMP: Limits unavailable");
    expect(bar.innerText).not.toContain("83%");
    expect(bar.innerText).toContain("PROVE");
    if (width === 883) {
      expect(bar.innerText).toContain("Round 2");
      expect(bar.innerText).toContain("2/3");
      expect(bar.innerText).toContain("Agents");
      expect(bar.innerText).toContain("1 working");
      expect(bar.querySelector('[data-thread-status-item="editor"]')).toBeVisible();
      expect(bar.querySelector('[data-thread-status-item="agents"]')).toHaveAccessibleName(
        "Agents 2",
      );
      expect(state.spendRequest).not.toHaveBeenCalled();
      expect(state.refreshLimits).not.toHaveBeenCalled();
      expect(tasks!.getBoundingClientRect().top).toBeGreaterThanOrEqual(
        getDetailsTrigger(bar).getBoundingClientRect().bottom,
      );
      await page.screenshot({ path: "../../../../../tmp/thread-status-omp.png", element: bar });
    }
    const trigger = getDetailsTrigger(bar).getBoundingClientRect();
    expect(trigger.width).toBeGreaterThan(0);
    expect(trigger.right).toBeLessThanOrEqual(width);
    expect(trigger.left).toBeGreaterThanOrEqual(0);
    expect(bar.scrollWidth).toBeLessThanOrEqual(bar.clientWidth + 1);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  }
  expect(tasks).not.toBeVisible();
  await page.screenshot({ path: "../../../../../tmp/thread-status-narrow.png", element: bar });

  const dialog = await openStatusDetails();
  await expect.element(dialog.getByText(/Wire bottom status bar/)).toBeVisible();
  await expect.element(dialog.getByRole("combobox", { name: /^Branch:/ })).toBeVisible();
  await expect.element(dialog.getByText("Context", { exact: true })).toBeVisible();
  expect(dialog.element().scrollWidth).toBeLessThanOrEqual(dialog.element().clientWidth + 1);
  await vi.waitFor(() => {
    const popup = dialog.element().getBoundingClientRect();
    expect(popup.left).toBeGreaterThanOrEqual(0);
    expect(popup.right).toBeLessThanOrEqual(window.innerWidth);
    expect(popup.bottom).toBeLessThanOrEqual(bar.getBoundingClientRect().top);
  });
  await page.screenshot({ path: "../../../../../tmp/thread-status-details.png" });
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    threadDetailsItems: {
      tasks: true,
      usage: true,
      workflow: false,
      lineage: false,
      sideChats: false,
    },
  });
  await screen.rerender(
    <Panel
      fixture={fixture}
      taskList={taskList}
      usage={{
        providerInstanceId: omp.instanceId,
        providers: [omp],
        sources: [],
        model: null,
        contextWindow,
      }}
    />,
  );
  await expect.element(page.getByRole("button", { name: /Tasks.*1 working/ })).toBeVisible();
  expect(bar.innerText).toContain("OMP: Limits unavailable");
  expect(bar.scrollWidth).toBeLessThanOrEqual(bar.clientWidth + 1);
  await page.screenshot({ path: "../../../../../tmp/thread-status-tasks.png", element: bar });
});

it("opens details by keyboard and keeps the trigger and external toggle in sync", async () => {
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: "/work/repo",
    repo: { currentBranch: "main", refs: [] },
  });
  await using _screen = await render(<Panel fixture={fixture} isGitRepo />);
  const bar = getStatusBar();
  const trigger = getDetailsTrigger(bar);
  expect(trigger).toHaveAccessibleName("Show thread details");
  expect(trigger).toHaveAttribute("aria-expanded", "false");
  trigger.focus();
  await userEvent.keyboard("{Enter}");
  const dialog = page.getByRole("dialog", { name: "Thread details" });
  await expect.element(dialog).toBeVisible();
  expect(trigger).toHaveAccessibleName("Hide thread details");
  expect(trigger).toHaveAttribute("aria-expanded", "true");
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(page.elementLocator(trigger)).toHaveFocus();
  expect(trigger).toHaveAttribute("aria-expanded", "false");

  await userEvent.click(trigger);
  await expect.element(dialog).toBeVisible();
  await userEvent.click(trigger);
  await expect.element(dialog).not.toBeInTheDocument();

  await act(() => useRightPanelStore.getState().toggleThreadPanel(threadRef, "popover"));
  await expect.element(dialog).toBeVisible();
  expect(trigger).toHaveAttribute("aria-expanded", "true");
  await act(() => useRightPanelStore.getState().toggleThreadPanel(threadRef, "popover"));
  await expect.element(dialog).not.toBeInTheDocument();
  expect(trigger).toHaveAttribute("aria-expanded", "false");
});

it("opens Changes directly and honors hidden changes and context", async () => {
  const onOpenChanges = vi.fn();
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: "/work/repo",
    repo: {
      currentBranch: "feature/bar-actions",
      refs: [
        {
          name: "feature/bar-actions",
          current: true,
          isDefault: false,
          worktreePath: "/work/repo",
        },
      ],
    },
    workingTree: { insertions: 12, deletions: 3 },
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    threadDetailsItems: { changes: true, context: true },
  });
  const contextWindow = deriveLatestContextWindowSnapshot([], {
    usedTokens: 50_000,
    maxTokens: 200_000,
    updatedAt: "2026-12-10T00:00:00.000Z",
  });

  const panel = () => (
    <Panel
      fixture={fixture}
      isGitRepo
      onMachines
      withScripts
      onOpenChanges={onOpenChanges}
      usage={{
        providerInstanceId: null,
        providers: [],
        sources: [],
        model: null,
        contextWindow,
      }}
    />
  );
  await using screen = await render(panel());

  const bar = getStatusBar();
  await expect.element(page.elementLocator(bar)).toBeVisible();
  expect(bar.textContent).toContain("+12");
  expect(bar.textContent).toContain("25%");

  const changes = screen.getByRole("button", { name: /12 additions, 3 deletions/ });
  await changes.click();
  expect(onOpenChanges).toHaveBeenCalledOnce();

  await expect
    .element(page.getByRole("dialog", { name: "Thread details" }))
    .not.toBeInTheDocument();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    threadDetailsItems: { changes: false, context: false },
  });
  await screen.rerender(panel());
  await expect.element(changes).not.toBeInTheDocument();
  expect(bar.textContent).not.toContain("+12");
  expect(bar.textContent).not.toContain("25%");

  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    threadDetailsItems: { changes: true, context: true },
  });
  await screen.rerender(panel());
  await expect.element(changes).toBeVisible();
  expect(bar.textContent).toContain("+12");
  expect(bar.textContent).toContain("25%");
});

it("gives screen readers the context row's details in its name, on an element with a role", async () => {
  await using _screen = await render(
    <ThreadDetailsContext
      environmentId={threadRef.environmentId}
      usage={{
        usedTokens: 91_325,
        maxTokens: 1_000_000,
        usedPercentage: 9.1325,
        remainingTokens: 908_675,
        remainingPercentage: 90.8675,
        inputTokens: 91_273,
        cachedInputTokens: 90_810,
        outputTokens: 52,
        autoCompactThreshold: 967_000,
        updatedAt: "2026-12-24T00:00:00.000Z",
      }}
    />,
  );

  const row = page.getByLabelText(/^Context: 9% used/);
  // NVDA browse mode ignores the name of an element without a role.
  await expect.element(row).toHaveAttribute("role");
  await expect.element(row).toHaveAccessibleName(/cached.*output.*compact/i);
});
