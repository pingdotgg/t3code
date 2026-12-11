import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  AuthSourceControlWriteScope,
  EnvironmentId,
  PluginCardError,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  UsageLimitSourceId,
  type AuthSessionState,
  type OrchestrationV2ThreadShell,
  type PluginLiveInitiative,
  type PluginLiveState,
  type ScopedThreadRef,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ThreadPullRequestLink,
  type VcsRef,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { collectProviderUsageLimits } from "@t3tools/shared/usageLimits";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const SCRATCH_ROOT = "/home/user/.t3/scratch";

const state = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    workspaceRoot: "",
    folder: "",
    pullRequests: [] as unknown[],
    configLoaded: true,
    hasServerThread: true,
    statusAtom: null as unknown,
    refsAtom: null as unknown,
    usageNow: "",
    connectionPhase: "connected",
    relationshipShells: [] as OrchestrationV2ThreadShell[],
    pair: null as { pair: { lifecycle: string; seats: [] }; role: string } | null,
    refresh: vi.fn(),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    publish() {
      for (const listener of listeners) listener();
    },
  };
});

vi.mock(import("~/hooks/useNowMinute"), async () => {
  const { useSyncExternalStore } = await import("react");
  return { useNowMinute: () => useSyncExternalStore(state.subscribe, () => state.usageNow) };
});

vi.mock(import("./pair/pairState"), async (importOriginal) => {
  const { useSyncExternalStore } = await import("react");
  return {
    ...(await importOriginal()),
    usePairForThread: (() => useSyncExternalStore(state.subscribe, () => state.pair)) as never,
  };
});

// Its gauges need a live host sample; this file asks only whether the panel shows the block.
vi.mock(import("./ThreadDetailsMachineLoad"), () => ({
  ThreadDetailsMachineLoad: () => <p>Machine load gauges</p>,
}));

vi.mock(import("~/state/environments"), async (importOriginal) => {
  const { useSyncExternalStore } = await import("react");
  return {
    ...(await importOriginal()),
    useEnvironment: ((environmentId: EnvironmentId | null) => ({
      environmentId,
      label: "Remote devbox",
      connection: { phase: useSyncExternalStore(state.subscribe, () => state.connectionPhase) },
    })) as typeof import("~/state/environments").useEnvironment,
  };
});

vi.mock(import("~/state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      refreshProviders: {
        ...actual.serverEnvironment.refreshProviders,
        run: (_registry, command) =>
          Effect.sync(() => {
            state.refresh(command);
            return { providers: [] };
          }),
      } satisfies typeof actual.serverEnvironment.refreshProviders,
    },
  };
});

vi.mock(import("~/rpc/pluginCards"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    pluginLiveStateAtomFamily: (request) =>
      request.environmentId === threadRef.environmentId
        ? initiativeSource
        : actual.pluginLiveStateAtomFamily(request),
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
    useThreadRelationshipShells: () => state.relationshipShells,
    readThreadShell: threadShell as never,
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
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
  getClientSettings,
} from "../../hooks/useSettings";
import appCss from "../../index.css?inline";
import { useRightPanelStore } from "../../rightPanelStore";
import { ThreadDetailsItemsRow } from "../settings/ThreadDetailsItemsRow";
import { PopoverCreateHandle } from "../ui/popover";
import { ChatCanvasContext } from "./ChatCanvasContext";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
import { ThreadDetailsPanel } from "./ThreadDetailsPanel";
import type { ThreadDetailsUsageInput } from "./ThreadDetailsUsage";

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};
type InitiativeResult = AsyncResult.AsyncResult<PluginLiveState, PluginCardError>;
const initiativeSource = Atom.make<InitiativeResult>(AsyncResult.initial(true));
const container = { width: 1200, height: 800 };
const placement = { x: 908, y: 0, right: 12, width: 280, height: 400 } as const;

function setup(input: {
  workspaceRoot: string;
  folder: string;
  pullRequests?: ThreadPullRequestLink[];
  configLoaded?: boolean;
  hasServerThread?: boolean;
  repo?: { currentBranch: string; refs: readonly VcsRef[] };
  workingTree?: { insertions: number; deletions: number };
  draftId?: DraftId;
}) {
  state.configLoaded = input.configLoaded ?? true;
  state.workspaceRoot = input.workspaceRoot;
  state.folder = input.folder;
  state.pullRequests = input.pullRequests ?? [];
  state.hasServerThread = input.hasServerThread ?? true;
  state.relationshipShells = [];
  state.pair = null;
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

const emptyUsage: ThreadDetailsUsageInput = {
  providerInstanceId: null,
  model: null,
  providers: [],
  sources: [],
  contextWindow: null,
};

function Panel({
  fixture,
  usage = emptyUsage,
  environmentId = threadRef.environmentId,
  panelHeight = placement.height,
  draftId,
  draftEnvMode,
  worktreePath,
  isGitRepo = false,
  offersWorkspaceModes = false,
  forceNewWorktree = false,
  onMachines = false,
  withScripts = false,
}: {
  fixture: ReturnType<typeof setup>;
  usage?: ThreadDetailsUsageInput;
  environmentId?: EnvironmentId;
  panelHeight?: number;
  draftId?: DraftId;
  /** Renders an unsent draft in this mode instead of a started thread. */
  draftEnvMode?: "local" | "worktree";
  worktreePath?: string | null;
  isGitRepo?: boolean;
  offersWorkspaceModes?: boolean;
  forceNewWorktree?: boolean;
  onMachines?: boolean;
  withScripts?: boolean;
}) {
  const noop = () => {};
  const scriptResult = async () => ({ ok: true }) as never;
  return (
    <ChatCanvasContext
      value={{
        container,
        lane: { padding: 48, minChatWidth: 640 },
        layout: resolveChatCanvasLayout({ container, preview: null }),
        previewKey: null,
        measureDetailsCard: noop,
        detailsCardTopInset: 0,
        preferredDetailsCard: placement,
        detailsCardPlacement: { ...placement, height: panelHeight },
      }}
    >
      <ThreadDetailsPanel
        anchor={fixture.anchor}
        handle={fixture.handle}
        environmentId={environmentId}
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
        usage={usage}
        taskList={null}
      />
    </ChatCanvasContext>
  );
}

<<<<<<< HEAD
it("offers no git controls in a No project thread, but shows its linked pull request", async () => {
  using fixture = setup({
    workspaceRoot: SCRATCH_ROOT,
    folder: `${SCRATCH_ROOT}/thread`,
    pullRequests: [linkedPullRequest],
  });
  await using _screen = await render(<Panel fixture={fixture} />);
  await expect.element(page.getByText("#27513")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Initialize Git" }))
    .not.toBeInTheDocument();
});

it("shows Current checkout where no worktree can come from, even when New worktree is the default", async () => {
  using fixture = setup({ workspaceRoot: SCRATCH_ROOT, folder: SCRATCH_ROOT });
  await using _screen = await render(<Panel fixture={fixture} draftEnvMode="worktree" />);
  await expect.element(page.getByLabelText("Run context: Current checkout")).toBeVisible();
  await expect.element(page.getByRole("button", { name: /Run context/ })).not.toBeInTheDocument();
});

it("offers only machines where no worktree can come from and several machines exist", async () => {
  using fixture = setup({ workspaceRoot: SCRATCH_ROOT, folder: SCRATCH_ROOT });
  await using _screen = await render(
    <Panel fixture={fixture} draftEnvMode="worktree" onMachines />,
  );
  await page.getByRole("button", { name: "Run context: This Mac, Current checkout" }).click();
  await expect.element(page.getByText("Run on")).toBeVisible();
  await expect.element(page.getByText("New worktree")).not.toBeInTheDocument();
});

const sessionReset = new Date(2026, 10, 20, 14, 14).toISOString();
const weeklyReset = new Date(2026, 10, 24, 9).toISOString();
const liveReading: ServerProviderUsageLimits = {
  checkedAt: new Date(2026, 10, 20, 12).toISOString(),
  windows: [
    {
      id: "session",
      kind: "session",
      label: "Session",
      usedPercent: 42,
      resetsAt: sessionReset,
      windowDurationMins: 300,
    },
    {
      id: "weekly",
      kind: "weekly",
      label: "Weekly",
      usedPercent: 18,
      resetsAt: weeklyReset,
      windowDurationMins: 10080,
    },
    { id: "opus", kind: "weekly", label: "Weekly · Opus", usedPercent: 100 },
  ],
};

const claude: ServerProvider = {
  instanceId: ProviderInstanceId.make("claude-work"),
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Work account",
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated", label: "Max" },
  checkedAt: liveReading.checkedAt,
  models: [],
  slashCommands: [],
  skills: [],
};

function usageReading(usageLimits?: ServerProviderUsageLimits): ThreadDetailsUsageInput {
  return {
    ...emptyUsage,
    providerInstanceId: claude.instanceId,
    providers: [{ ...claude, ...(usageLimits ? { usageLimits } : {}) }],
  };
}

function setupUsage() {
  state.usageNow = liveReading.checkedAt.slice(0, 16);
  state.connectionPhase = "connected";
  state.refresh.mockClear();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, timestampFormat: "24-hour" });
  const fixture = setup({ workspaceRoot: "/work/plain", folder: "/work/plain" });
  const stylesheet = document.createElement("style");
  stylesheet.textContent = appCss;
  document.head.append(stylesheet);
  return {
    ...fixture,
    [Symbol.dispose]() {
      stylesheet.remove();
      fixture[Symbol.dispose]();
      __resetClientSettingsPersistenceForTests();
    },
  };
}

/** Ids of the blocks the card shows, top to bottom. */
const shownBlockIds = () =>
  [...document.querySelectorAll<HTMLElement>("[data-thread-details-block-id]")]
    .filter((block) => block.getClientRects().length > 0)
    .map((block) => block.dataset.threadDetailsBlockId);

const usageTrigger = () => page.getByRole("button", { name: /Claude usage/ });
// The meter is a movable block, so its drag grip takes the tab stop before it.
async function tabToUsageTrigger() {
  const grip = page.getByRole("button", { name: "Move Usage meter" });
  (grip.element() as HTMLElement).focus();
  await userEvent.tab();
  await expect.element(usageTrigger()).toHaveFocus();
}
const usagePopover = () => page.getByRole("dialog", { name: "Claude usage" });

it.each(["focus", "hover", "click"] as const)(
  "shows header windows and opens every usage row on %s",
  async (interaction) => {
    using fixture = setupUsage();
    await using _screen = await render(
      <Panel fixture={fixture} usage={usageReading(liveReading)} />,
    );
    const trigger = usageTrigger();
    for (const text of ["5h", "42%", "2h", "7d", "18%", "Tue"]) {
      await expect.element(trigger.getByText(text, { exact: true })).toBeVisible();
    }
    const rail = trigger.getByTestId("usage-meter-fill").elements()[0]?.parentElement;
    const track = rail?.parentElement;
    const tick = rail?.nextElementSibling;
    expect(track?.getBoundingClientRect()).toMatchObject({ width: 32, height: 12 });
    expect(rail?.getBoundingClientRect().height).toBe(4);
    expect(rail?.style.clipPath).toMatch(/^polygon\(/);
    expect(tick?.getBoundingClientRect().width).toBe(1.5);
    expect(tick!.getBoundingClientRect().left - track!.getBoundingClientRect().left).toBeCloseTo(
      16.95,
      1,
    );
    await expect.element(trigger.getByText("100%", { exact: true })).not.toBeInTheDocument();
    await expect
      .element(trigger)
      .toHaveAccessibleName(
        /Work account.*Max.*42% used.*Under pace.*14:14.*18% used.*Under pace.*9:00/i,
      );
    await expect.element(usagePopover()).not.toBeInTheDocument();

    if (interaction === "focus") await tabToUsageTrigger();
    if (interaction === "hover") await trigger.hover();
    if (interaction === "click") await trigger.click();

    const popup = usagePopover();
    for (const text of [
      "Remote devbox · Claude · Work account · Max",
      "Session · 5 hours",
      "42% used",
      "Resets 14:14 · in 2h 14m",
      "Weekly · 7 days",
      "18% used",
      "Weekly · Opus",
      "100% used",
      "0% left",
      "The line is where even spending would be.",
    ]) {
      await expect.element(popup.getByText(text, { exact: true })).toBeVisible();
    }
    expect(popup.getByText("Under pace", { exact: true }).elements()).toHaveLength(2);
    await expect.element(popup.getByText(/Resets .*9:00 · in 3d 21h/)).toBeVisible();
    const popupTracks = popup
      .getByTestId("usage-meter-fill")
      .elements()
      .map((fill) => fill.parentElement?.parentElement);
    expect(
      popupTracks.map((element) => (element ? getComputedStyle(element).height : null)),
    ).toEqual(["16px", "16px", "16px"]);
    expect(popupTracks[2]?.children).toHaveLength(1);
  },
);

it.each([
  [96, "compact"],
  [48, "essential"],
] as const)(
  "keeps the usage meter visible in %i px of panel space",
  async (panelHeight, density) => {
    using fixture = setupUsage();
    await using _screen = await render(
      <Panel fixture={fixture} usage={usageReading(liveReading)} panelHeight={panelHeight} />,
    );
    await expect
      .element(page.getByRole("region", { name: "Thread details" }))
      .toHaveAttribute("data-density", density);
    const trigger = usageTrigger();
    await expect.element(trigger.getByText("42%", { exact: true })).toBeVisible();
  },
);

it("uses the model-filtered account selection in the usage meter", async () => {
  using fixture = setupUsage();
  const endpoint = "http://127.0.0.1:8317";
  const model = "claude-opus-5-5";
  const workEmail = "work@example.com";
  const usage: ThreadDetailsUsageInput = {
    ...usageReading(liveReading),
    model,
    providers: [
      {
        ...claude,
        auth: { ...claude.auth, type: "customEndpoint", endpoint, email: workEmail },
        usageLimits: liveReading,
      },
    ],
    sources: [
      {
        id: UsageLimitSourceId.make("proxy"),
        kind: "cliproxy",
        label: "Proxy",
        origin: endpoint,
        checkedAt: liveReading.checkedAt,
        accounts: [
          {
            id: "work",
            driver: claude.driver,
            email: workEmail,
            models: ["claude-sonnet-5"],
            usageLimits: liveReading,
          },
          {
            id: "opus",
            driver: claude.driver,
            models: [model],
            usageLimits: liveReading,
          },
        ],
      },
    ],
  };
  const { providers, sources } = usage;
  const now = Date.parse(liveReading.checkedAt);
  expect(
    collectProviderUsageLimits(claude.instanceId, providers, sources, now, model)?.accounts.map(
      (account) => account.id,
    ),
  ).toEqual(["proxy:opus"]);
  expect(
    collectProviderUsageLimits(claude.instanceId, providers, sources, now, null)?.accounts.map(
      (account) => account.id,
    ),
  ).toEqual(["claude-work", "proxy:opus"]);

  await using screen = await render(<Panel fixture={fixture} usage={{ ...usage, model: null }} />);
  await tabToUsageTrigger();
  const popup = usagePopover();
  await expect
    .element(popup.getByText("Remote devbox · Claude · Work account · Max"))
    .toBeVisible();

  await screen.rerender(<Panel fixture={fixture} usage={usage} />);
  await expect
    .element(popup.getByText("Remote devbox · Work account · Max", { exact: true }))
    .toBeVisible();
  await expect.element(usageTrigger().getByText("42%", { exact: true })).toBeVisible();
});

it("keeps the usage fill and pace tick aligned in a right-to-left panel", async () => {
  using fixture = setupUsage();
  await using _screen = await render(
    <div dir="rtl">
      <Panel fixture={fixture} usage={usageReading(liveReading)} />
    </div>,
  );
  const trigger = usageTrigger();
  await expect.element(trigger.getByText("42%", { exact: true })).toBeVisible();
  const [fill] = trigger.getByTestId("usage-meter-fill").elements();
  const rail = fill!.parentElement!;
  expect(fill!.getBoundingClientRect().left).toBe(rail.getBoundingClientRect().left);
  expect(fill!.getBoundingClientRect().width).toBeCloseTo(13.44, 1);
});

it("shows one monthly chip and names the default account by its provider label", async () => {
  using fixture = setupUsage();
  const instanceId = ProviderInstanceId.make("claudeAgent");
  await using _screen = await render(
    <Panel
      fixture={fixture}
      usage={{
        ...emptyUsage,
        providerInstanceId: instanceId,
        providers: [
          {
            ...claude,
            instanceId,
            displayName: " ",
            usageLimits: {
              ...liveReading,
              windows: [
                {
                  id: "monthly",
                  kind: "monthly",
                  label: "Monthly",
                  usedPercent: 7,
                  windowDurationMins: 43_200,
                },
              ],
            },
          },
        ],
      }}
    />,
  );
  const trigger = usageTrigger();
  await expect.element(trigger.getByText("30d", { exact: true })).toBeVisible();
  await expect.element(trigger.getByText("7%", { exact: true })).toBeVisible();
  expect(trigger.getByTestId("usage-meter-fill").elements()).toHaveLength(1);
  expect(trigger.element()).toHaveAccessibleName(
    "Claude usage. Claude · Max. Monthly · 30 days, 7% used, Pace unavailable, Reset time unavailable",
  );
});

it.each([
  [0, "bg-foreground"],
  [79, "bg-foreground"],
  [80, "bg-warning"],
  [89, "bg-warning"],
  [90, "bg-error"],
  [100, "bg-error"],
] as const)("uses the correct fill for %i percent used", async (usedPercent, color) => {
  using fixture = setupUsage();
  const limits = { ...liveReading, windows: [{ ...liveReading.windows[0]!, usedPercent }] };
  await using _screen = await render(<Panel fixture={fixture} usage={usageReading(limits)} />);
  const trigger = usageTrigger();
  await expect.element(trigger.getByText(`${usedPercent}%`, { exact: true })).toBeVisible();
  await expect.element(trigger.getByTestId("usage-meter-fill")).toHaveClass(color);
  expect((trigger.getByTestId("usage-meter-fill").element() as HTMLElement).style.width).toBe(
    `${usedPercent}%`,
  );
  await expect.element(trigger.getByText("7d", { exact: true })).not.toBeInTheDocument();
});

it("shows no meter during provider loading or for a provider with no limits", async () => {
  using fixture = setupUsage();
  const loading = { ...emptyUsage, providerInstanceId: claude.instanceId };
  await using screen = await render(<Panel fixture={fixture} usage={loading} />);
  const workspace = page.getByRole("region", { name: "Workspace" });
  await expect.element(workspace).toBeVisible();
  await expect.element(usageTrigger()).not.toBeInTheDocument();

  await screen.rerender(<Panel fixture={fixture} usage={usageReading()} />);
  await expect.element(workspace).toBeVisible();
  await expect.element(usageTrigger()).not.toBeInTheDocument();

  await screen.rerender(<Panel fixture={fixture} usage={usageReading(liveReading)} />);
  await expect.element(usageTrigger().getByText("42%", { exact: true })).toBeVisible();
});

it.each([
  [undefined, "No limits reported."],
  [{ reason: "unsupported" }, "This account has no subscription limits."],
  [{ reason: "probeFailed", message: "Provider did not respond." }, "Provider did not respond."],
  [{ reason: "probeFailed" }, "Could not read limits."],
] satisfies [ServerProviderUsageLimits["unavailable"], string][])(
  "shows the unavailable reading %j and recovers on the next reading",
  async (unavailable, notice) => {
    using fixture = setupUsage();
    const limits = { ...liveReading, windows: unavailable ? liveReading.windows : [], unavailable };
    await using screen = await render(<Panel fixture={fixture} usage={usageReading(limits)} />);
    const trigger = usageTrigger();
    await expect.element(trigger.getByText("Usage unavailable", { exact: true })).toBeVisible();
    await expect.element(trigger.getByText("42%", { exact: true })).not.toBeInTheDocument();
    await tabToUsageTrigger();
    await expect.element(usagePopover().getByText(notice, { exact: true })).toBeVisible();
    await screen.rerender(<Panel fixture={fixture} usage={usageReading(liveReading)} />);
    await expect.element(trigger.getByText("42%", { exact: true })).toBeVisible();
    await expect.element(usagePopover().getByText(notice, { exact: true })).not.toBeInTheDocument();
  },
);

it.each([
  ["disconnect", "Reconnecting to Remote devbox… Showing the last known usage."],
  ["reset", "This window has reset. Waiting for the next reading."],
] as const)("mutes the last reading after %s and restores the live tone", async (cause, notice) => {
  using fixture = setupUsage();
  const session = { ...liveReading.windows[0]!, usedPercent: 90 };
  const usage = usageReading({ ...liveReading, windows: [session] });
  await using screen = await render(<Panel fixture={fixture} usage={usage} />);
  const trigger = usageTrigger();
  const fill = trigger.getByTestId("usage-meter-fill");
  await expect.element(fill).toHaveClass("bg-error");

  if (cause === "reset") {
    await act(() => {
      state.usageNow = sessionReset.slice(0, 16);
      state.publish();
    });
    await expect.element(fill).toHaveClass("bg-error");
    await expect.element(trigger.getByText("0m", { exact: true })).toBeVisible();
  }

  await act(() => {
    if (cause === "disconnect") state.connectionPhase = "reconnecting";
    if (cause === "reset")
      state.usageNow = new Date(2026, 10, 20, 14, 15).toISOString().slice(0, 16);
    state.publish();
  });
  await expect.element(trigger.getByText("90%", { exact: true })).toBeVisible();
  await expect.element(fill).toHaveClass("bg-muted-foreground");
  await expect.element(fill).not.toHaveClass("bg-error");
  await tabToUsageTrigger();
  await expect.element(usagePopover().getByText(notice, { exact: true })).toBeVisible();

  if (cause === "disconnect") {
    await act(() => {
      state.connectionPhase = "connected";
      state.publish();
    });
  } else {
    const updated = { ...session, resetsAt: new Date(2026, 10, 20, 18).toISOString() };
    await screen.rerender(
      <Panel fixture={fixture} usage={usageReading({ ...liveReading, windows: [updated] })} />,
    );
  }
  await expect.element(fill).toHaveClass("bg-error");
  await expect.element(usagePopover().getByText(notice, { exact: true })).not.toBeInTheDocument();
});

it("refreshes the thread environment when opened and throttles a repeated open", async () => {
  using fixture = setupUsage();
  const environmentId = EnvironmentId.make("usage-refresh-test");
  await using screen = await render(
    <>
      <Panel fixture={fixture} environmentId={environmentId} usage={usageReading(liveReading)} />
      <button type="button">Outside the details panel</button>
    </>,
  );
  const trigger = usageTrigger();
  const open = () => act(() => (trigger.element() as HTMLElement).click());
  const dismiss = () => screen.getByRole("button", { name: "Outside the details panel" }).click();
  const command = { environmentId, input: {} };
  const openedAt = Date.parse(liveReading.checkedAt);
  using now = vi.spyOn(Date, "now").mockReturnValue(openedAt);
  expect(state.refresh).not.toHaveBeenCalled();
  await open();
  await expect.element(usagePopover()).toBeVisible();
  expect(state.refresh.mock.calls).toEqual([[command]]);
  await dismiss();
  await expect.element(usagePopover()).not.toBeInTheDocument();
  now.mockReturnValue(openedAt + 299_999);
  await open();
  await expect.element(usagePopover()).toBeVisible();
  expect(state.refresh.mock.calls).toEqual([[command]]);
  await dismiss();
  await expect.element(usagePopover()).not.toBeInTheDocument();
  now.mockReturnValue(openedAt + 300_000);
  await open();
  await expect.element(usagePopover()).toBeVisible();
  expect(state.refresh.mock.calls).toEqual([[command], [command]]);
});

it("hides the usage meter from thread details and restores it from Settings", async () => {
  using fixture = setupUsage();
  await using screen = await render(
    <>
      <Panel fixture={fixture} usage={usageReading(liveReading)} />
      <ThreadDetailsItemsRow />
    </>,
  );
  const trigger = usageTrigger();
  await expect.element(trigger).toBeVisible();
  await userEvent.click(trigger, { button: "right" });
  const item = page.getByRole("menuitemcheckbox", { name: "Usage meter" });
  await item.click();
  await expect.element(trigger).not.toBeInTheDocument();
  await expect.element(page.getByRole("region", { name: "Workspace" })).toBeVisible();
  await userEvent.keyboard("{Escape}");

  const settings = screen.getByRole("button", { name: /^Thread details: / });
  (settings.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await item.click();
  await expect.element(trigger.getByText("42%", { exact: true })).toBeVisible();
});

const alpha: PluginLiveInitiative = {
  slug: "alpha",
  title: "Alpha",
  closed: false,
  wave: { current: 1, total: 2, partsSettled: 1, partsTotal: 3 },
  settled: { count: 2, total: 4 },
  running: 1,
  openDecisions: 0,
  spend: { usd: null, state: "unknown" },
  orchestratorThreadId: threadRef.threadId,
  asOf: "2026-11-20T12:00:00.000Z",
  parts: [],
};

const initiativeSnapshot = (...initiatives: PluginLiveInitiative[]) =>
  AsyncResult.success({
    asOf: alpha.asOf,
    initiatives,
    children: [],
    decisions: [],
    waitingThreadIds: [],
  } satisfies PluginLiveState);

function setupInitiative(
  initial: InitiativeResult = AsyncResult.initial(true),
  settings: Partial<typeof DEFAULT_CLIENT_SETTINGS> = {},
) {
  state.connectionPhase = "connected";
  state.usageNow = "2026-11-20T12:05";
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, ...settings });
  const fixture = setup({ workspaceRoot: "/work/plain", folder: "/work/plain" });
  const registry = AtomRegistry.make();
  registry.set(initiativeSource, initial);
  state.relationshipShells = [
    {
      id: threadRef.threadId,
      title: "Thread",
      lineage: {
        rootThreadId: threadRef.threadId,
        parentThreadId: null,
        relationshipToParent: null,
      },
      forkedFrom: null,
      delegatedFrom: {
        environmentId: EnvironmentId.make("parent-environment"),
        threadId: ThreadId.make("parent-thread"),
        title: "Parent thread",
      },
    } as Partial<OrchestrationV2ThreadShell> as OrchestrationV2ThreadShell,
  ];
  const stylesheet = document.createElement("style");
  stylesheet.textContent = appCss;
  document.head.append(stylesheet);
  return {
    panel: (usage?: ThreadDetailsUsageInput) => (
      <RegistryContext.Provider value={registry}>
        <Panel fixture={fixture} usage={usage ?? emptyUsage} panelHeight={700} />
      </RegistryContext.Provider>
    ),
    deliver: (result: InitiativeResult) => act(() => registry.set(initiativeSource, result)),
    [Symbol.dispose]() {
      registry.dispose();
      stylesheet.remove();
      fixture[Symbol.dispose]();
      __resetClientSettingsPersistenceForTests();
    },
  };
}

const pairOf = (lifecycle: string, role = "planner") => ({
  pair: { lifecycle, seats: [] as [] },
  role,
});
const machineLoadShown = () => shownBlockIds().includes("machineLoad");

it.each(["starting", "running", "reconciling", "degraded", "paused"])(
  "shows Machine load by default while the thread's pair is %s",
  async (lifecycle) => {
    using fixture = setupInitiative();
    state.pair = pairOf(lifecycle);
    await using _screen = await render(fixture.panel());
    await expect.element(page.getByText("Machine load gauges")).toBeVisible();
    expect(machineLoadShown()).toBe(true);
  },
);

it("shows Machine load on a seat thread of a running pair", async () => {
  using fixture = setupInitiative();
  state.pair = pairOf("running", "driver");
  await using _screen = await render(fixture.panel());
  await expect.element(page.getByText("Machine load gauges")).toBeVisible();
});

it.each([
  ["no pair", null],
  ["a stopped pair", pairOf("stopped")],
  ["a settled pair", pairOf("settled")],
  ["a declined pair", pairOf("declined")],
  ["a proposed pair", pairOf("proposed")],
])("keeps Machine load hidden with %s", async (_name, pair) => {
  using fixture = setupInitiative();
  state.pair = pair;
  await using _screen = await render(fixture.panel());
  await expect.element(page.getByRole("region", { name: "Workspace" })).toBeVisible();
  expect(machineLoadShown()).toBe(false);
  await expect.element(page.getByText("Machine load gauges")).not.toBeInTheDocument();
});

it("keeps Machine load off while a pair runs when the person turned it off", async () => {
  using fixture = setupInitiative(undefined, { threadDetailsItems: { machineLoad: false } });
  state.pair = pairOf("running");
  await using _screen = await render(fixture.panel());
  await expect.element(page.getByRole("region", { name: "Workspace" })).toBeVisible();
  expect(machineLoadShown()).toBe(false);
});

it("keeps Machine load on after the pair stops when the person turned it on", async () => {
  using fixture = setupInitiative(undefined, { threadDetailsItems: { machineLoad: true } });
  state.pair = pairOf("stopped");
  await using _screen = await render(fixture.panel());
  await expect.element(page.getByText("Machine load gauges")).toBeVisible();
});

it("stores turning Machine load off while a pair runs", async () => {
  using fixture = setupInitiative();
  state.pair = pairOf("running");
  await using _screen = await render(fixture.panel());
  await expect.element(page.getByText("Machine load gauges")).toBeVisible();
  await userEvent.click(page.getByText("Machine load gauges"), { button: "right" });
  const item = page.getByRole("menuitemcheckbox", { name: "Machine load" });
  await expect.element(item).toBeChecked();
  await item.click();
  await expect.element(page.getByText("Machine load gauges")).not.toBeInTheDocument();
  expect(getClientSettings().threadDetailsItems.machineLoad).toBe(false);
});

it("follows the pair's new state when the snapshot changes", async () => {
  using fixture = setupInitiative();
  state.pair = pairOf("running");
  await using _screen = await render(fixture.panel());
  await expect.element(page.getByText("Machine load gauges")).toBeVisible();
  state.pair = pairOf("settled");
  await act(() => state.publish());
  await expect.element(page.getByText("Machine load gauges")).not.toBeInTheDocument();
  state.pair = pairOf("degraded");
  await act(() => state.publish());
  await expect.element(page.getByText("Machine load gauges")).toBeVisible();
});

const initiativeRegion = () => page.getByRole("region", { name: "Initiative" });

it("shows the thread's initiative as the block after Lineage and side chats", async () => {
  using fixture = setupInitiative(initiativeSnapshot(alpha), {
    threadDetailsItems: { usage: true },
  });
  await using _screen = await render(fixture.panel(usageReading(liveReading)));
  await expect.element(initiativeRegion()).toBeVisible();
  await expect.element(initiativeRegion().getByRole("link", { name: "Alpha" })).toBeVisible();
  await expect.element(initiativeRegion().getByText("Runs settled")).toBeVisible();
  const ids = shownBlockIds();
  const ordered = ["environment", "relationships", "initiative", "usage", "usageMeter"];
  expect(ids.filter((id) => id !== undefined && ordered.includes(id))).toEqual(ordered);
  expect(ids.indexOf("initiative")).toBe(ids.indexOf("relationships") + 1);
  expect(ids[ids.indexOf("usage") + 1]).toBe("usageMeter");
});

it("puts the initiative block where the saved block order puts it", async () => {
  using fixture = setupInitiative(initiativeSnapshot(alpha), {
    threadDetailsOrder: ["relationships", "initiative", "environment"],
  });
  await using _screen = await render(fixture.panel());
  await expect.element(initiativeRegion()).toBeVisible();
  expect(
    shownBlockIds().filter(
      (id) => id === "initiative" || id === "environment" || id === "relationships",
    ),
  ).toEqual(["relationships", "initiative", "environment"]);
});

it("omits the initiative block when the item is turned off", async () => {
  using fixture = setupInitiative(initiativeSnapshot(alpha), {
    threadDetailsItems: { initiative: false },
  });
  await using _screen = await render(fixture.panel());
  await expect.element(page.getByRole("region", { name: "Workspace" })).toBeVisible();
  await expect.element(initiativeRegion()).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Move Initiative" }))
    .not.toBeInTheDocument();
});

it("shows nothing for the initiative until its read settles, then shows it", async () => {
  using fixture = setupInitiative();
  await using _screen = await render(fixture.panel());
  await expect.element(page.getByRole("region", { name: "Workspace" })).toBeVisible();
  await expect.element(initiativeRegion()).not.toBeInTheDocument();
  expect(shownBlockIds()).not.toContain("initiative");

  await fixture.deliver(initiativeSnapshot(alpha));
  await expect.element(initiativeRegion().getByRole("link", { name: "Alpha" })).toBeVisible();
  expect(shownBlockIds()).toContain("initiative");
});

it("removes the initiative block when the thread no longer has one, keeping the other blocks", async () => {
  using fixture = setupInitiative(initiativeSnapshot(alpha));
  await using _screen = await render(fixture.panel());
  await expect.element(initiativeRegion()).toBeVisible();

  await fixture.deliver(initiativeSnapshot());
  await expect.element(initiativeRegion()).not.toBeInTheDocument();
  expect(shownBlockIds()).not.toContain("initiative");
  await expect.element(page.getByRole("region", { name: "Workspace" })).toBeVisible();
});

it("keeps other blocks usable when the first initiative read fails and recovers on success", async () => {
  using fixture = setupInitiative();
  await using _screen = await render(fixture.panel());
  await expect.element(page.getByRole("region", { name: "Workspace" })).toBeVisible();

  await fixture.deliver(AsyncResult.fail(new PluginCardError({ reason: "source-failed" })));
  await expect.element(initiativeRegion()).not.toBeInTheDocument();
  expect(shownBlockIds()).not.toContain("initiative");
  await expect.element(page.getByRole("button", { name: /Parent thread/ })).toBeEnabled();

  await fixture.deliver(initiativeSnapshot(alpha));
  await expect.element(initiativeRegion().getByRole("link", { name: "Alpha" })).toBeVisible();
});

it("keeps the last shown initiative while the connection is down", async () => {
  using fixture = setupInitiative(initiativeSnapshot(alpha));
  await using _screen = await render(fixture.panel());
  await expect.element(initiativeRegion()).toBeVisible();

  await fixture.deliver(AsyncResult.fail(new PluginCardError({ reason: "unavailable" })));
  await expect.element(initiativeRegion().getByRole("link", { name: "Alpha" })).toBeVisible();

  await fixture.deliver(initiativeSnapshot());
  await expect.element(initiativeRegion()).not.toBeInTheDocument();
});

it("shows a linked pull request in a folder that is not a git repository", async () => {
  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
    pullRequests: [linkedPullRequest],
  });
  await using _screen = await render(<Panel fixture={fixture} />);
  await expect.element(page.getByRole("region", { name: "Workspace" })).toBeVisible();
  await expect.element(page.getByText("#27513")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Initialize Git" })).toBeVisible();
});

it("offers no Initialize Git before the server config says where No project lives", async () => {
  using fixture = setup({
    workspaceRoot: SCRATCH_ROOT,
    folder: `${SCRATCH_ROOT}/thread`,
    configLoaded: false,
  });
  await using _screen = await render(<Panel fixture={fixture} />);
  await expect.element(page.getByRole("region", { name: "Workspace" })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Initialize Git" }))
    .not.toBeInTheDocument();
});

it("lists the t3.json actions on disk when the actions menu opens again after the file changed", async () => {
  using fixture = setup({ workspaceRoot: "/work/plain", folder: "/work/plain" });
  const t3Json = (name: string) =>
    JSON.stringify({ scripts: [{ name, command: `npm run dev -- --port ${name.slice(-4)}` }] });
  t3File.disk = t3Json("Dev 4100");
  t3File.cached = t3File.disk;
  await using _screen = await render(<Panel fixture={fixture} withScripts />);

  const chooser = page.getByRole("button", { name: "Choose project action" });
  await chooser.click();
  await expect.element(page.getByRole("menuitem", { name: /Dev 4100/ })).toBeVisible();
  await chooser.click();
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();

  // A setup hook rewrites this checkout's t3.json outside RuCode.
  t3File.disk = t3Json("Dev 4200");

  await chooser.click();
  await expect.element(page.getByRole("menuitem", { name: /Dev 4200/ })).toBeVisible();
});

||||||| 163c174803
it("offers no git controls in a No project thread, but shows its linked pull request", async () => {
  using fixture = setup({
    workspaceRoot: SCRATCH_ROOT,
    folder: `${SCRATCH_ROOT}/thread`,
    pullRequests: [linkedPullRequest],
  });
  await using _screen = await render(<Panel fixture={fixture} />);
  await expect.element(page.getByText("#27513")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Initialize Git" }))
    .not.toBeInTheDocument();
});

it("shows Current checkout where no worktree can come from, even when New worktree is the default", async () => {
  using fixture = setup({ workspaceRoot: SCRATCH_ROOT, folder: SCRATCH_ROOT });
  await using _screen = await render(<Panel fixture={fixture} draftEnvMode="worktree" />);
  await expect.element(page.getByLabelText("Run context: Current checkout")).toBeVisible();
  await expect.element(page.getByRole("button", { name: /Run context/ })).not.toBeInTheDocument();
});

it("offers only machines where no worktree can come from and several machines exist", async () => {
  using fixture = setup({ workspaceRoot: SCRATCH_ROOT, folder: SCRATCH_ROOT });
  await using _screen = await render(
    <Panel fixture={fixture} draftEnvMode="worktree" onMachines />,
  );
  await page.getByRole("button", { name: "Run context: This Mac, Current checkout" }).click();
  await expect.element(page.getByText("Run on")).toBeVisible();
  await expect.element(page.getByText("New worktree")).not.toBeInTheDocument();
});

it("shows a linked pull request in a folder that is not a git repository", async () => {
  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
    pullRequests: [linkedPullRequest],
  });
  await using _screen = await render(<Panel fixture={fixture} />);
  await expect.element(page.getByRole("region", { name: "Workspace" })).toBeVisible();
  await expect.element(page.getByText("#27513")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Initialize Git" })).toBeVisible();
});

it("offers no Initialize Git before the server config says where No project lives", async () => {
  using fixture = setup({
    workspaceRoot: SCRATCH_ROOT,
    folder: `${SCRATCH_ROOT}/thread`,
    configLoaded: false,
  });
  await using _screen = await render(<Panel fixture={fixture} />);
  await expect.element(page.getByRole("region", { name: "Workspace" })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Initialize Git" }))
    .not.toBeInTheDocument();
});

it("lists the t3.json actions on disk when the actions menu opens again after the file changed", async () => {
  using fixture = setup({ workspaceRoot: "/work/plain", folder: "/work/plain" });
  const t3Json = (name: string) =>
    JSON.stringify({ scripts: [{ name, command: `npm run dev -- --port ${name.slice(-4)}` }] });
  t3File.disk = t3Json("Dev 4100");
  t3File.cached = t3File.disk;
  await using _screen = await render(<Panel fixture={fixture} withScripts />);

  const chooser = page.getByRole("button", { name: "Choose project action" });
  await chooser.click();
  await expect.element(page.getByRole("menuitem", { name: /Dev 4100/ })).toBeVisible();
  await chooser.click();
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();

  // A setup hook rewrites this checkout's t3.json outside RuCode.
  t3File.disk = t3Json("Dev 4200");

  await chooser.click();
  await expect.element(page.getByRole("menuitem", { name: /Dev 4200/ })).toBeVisible();
});

=======
>>>>>>> 48308f146c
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
