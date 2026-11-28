import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ScopedThreadRef,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { AsyncResult, Atom } from "effect/reactivity";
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
    usageNow: "",
    connectionPhase: "connected",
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
        run: async (_registry, command) => {
          state.refresh(command);
          return AsyncResult.success({ providers: [] });
        },
      } satisfies typeof actual.serverEnvironment.refreshProviders,
    },
  };
});

vi.mock(import("~/state/entities"), async (importOriginal) => ({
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
  useQuietThreadShell: ((ref: unknown) =>
    ref === null
      ? null
      : {
          id: "thread",
          environmentId: "environment",
          projectId: "project",
          worktreePath: state.folder,
          branch: null,
          pullRequests: state.pullRequests,
        }) as never,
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
}));
// Neither folder is a repository, which is what the server reports for both.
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
    vcsEnvironment: { ...actual.vcsEnvironment, status: (() => notARepo) as never },
  };
});

import { act, render } from "../../../test/render";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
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
const container = { width: 1200, height: 800 };
const placement = { x: 908, y: 0, right: 12, width: 280, height: 400 } as const;
const linkedPullRequest: ThreadPullRequestLink = {
  host: "github.com",
  repository: "pingdotgg/t3code",
  number: 27513,
  url: "https://github.com/pingdotgg/t3code/pull/27513",
  source: "manual",
  linkedAt: "2026-10-30T00:00:00.000Z",
  snapshot: null,
  stack: null,
};

function setup(input: {
  workspaceRoot: string;
  folder: string;
  pullRequests?: ThreadPullRequestLink[];
  configLoaded?: boolean;
}) {
  state.configLoaded = input.configLoaded ?? true;
  state.workspaceRoot = input.workspaceRoot;
  state.folder = input.folder;
  state.pullRequests = input.pullRequests ?? [];
  useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    [Symbol.dispose]: () => anchor.remove(),
  };
}

const emptyUsage: ThreadDetailsUsageInput = {
  providerInstanceId: null,
  providers: [],
  sources: [],
  contextWindow: null,
};

function Panel({
  fixture,
  usage = emptyUsage,
  environmentId = threadRef.environmentId,
  panelHeight = placement.height,
}: {
  fixture: ReturnType<typeof setup>;
  usage?: ThreadDetailsUsageInput;
  environmentId?: EnvironmentId;
  panelHeight?: number;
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
        registerTimeline: noop,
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
        composerDraftTarget={threadRef}
        worktreePath={state.folder}
        isServerThread
        activeProjectName={state.workspaceRoot === SCRATCH_ROOT ? "No project" : "plain"}
        activeProjectScripts={undefined}
        preferredScriptId={null}
        keybindings={[]}
        availableEditors={[]}
        showOpenInPicker={false}
        openInShortcutEnabled={false}
        gitCwd={state.folder}
        workspaceMutationId={null}
        isGitRepo={false}
        envLocked
        availableEnvironments={[]}
        onEnvModeChange={noop}
        envMode="local"
        startFromOrigin={false}
        onStartFromOriginChange={noop}
        onComposerFocusRequest={noop}
        onRunProjectScript={noop}
        onAddProjectScript={scriptResult}
        onUpdateProjectScript={scriptResult}
        onDeleteProjectScript={scriptResult}
        usage={usage}
      />
    </ChatCanvasContext>
  );
}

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

const usageTrigger = () => page.getByRole("button", { name: /Claude usage/ });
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
    expect(trigger.element().closest(".group\\/details-items")?.firstElementChild).toBe(
      trigger.element().parentElement,
    );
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

    if (interaction === "focus") await userEvent.tab();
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
  "keeps the usage meter at the top in %i px of panel space",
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
    expect(trigger.element().closest(".group\\/details-items")?.firstElementChild).toBe(
      trigger.element().parentElement,
    );
  },
);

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
    await userEvent.tab();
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
  await userEvent.tab();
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
  trigger
    .element()
    .dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 900, clientY: 20 }),
    );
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
