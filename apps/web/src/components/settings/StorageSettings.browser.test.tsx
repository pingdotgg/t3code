import type { Screen } from "../../../test/render";
import { act, fakeTimers, render } from "../../../test/render";
import { RegistryProvider } from "@effect/atom-react";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ManagedWorktreeGroup,
  type ResidualWorktreesListResult,
  type StorageCleanupReport,
} from "@t3tools/contracts";
import { type ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

const state = vi.hoisted(() => ({
  settings: {} as typeof DEFAULT_SERVER_SETTINGS,
  targets: [] as Array<{ environmentId: string; settings: typeof DEFAULT_SERVER_SETTINGS }>,
  run: vi.fn(),
  update: vi.fn(),
  report: null as StorageCleanupReport | null,
  managed: [] as ReadonlyArray<ManagedWorktreeGroup>,
  residuals: { directories: [], results: [] } as ResidualWorktreesListResult,
  toastAdd: vi.fn(),
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const report = Atom.make(() => ({ _tag: "Success", value: state.report, waiting: false }));
  const managed = Atom.make(() => ({ _tag: "Success", value: state.managed, waiting: false }));
  const residuals = Atom.make(() => ({ _tag: "Success", value: state.residuals, waiting: false }));
  const allowed = Atom.make(true);
  const config = Atom.make(() => ({
    environment: { capabilities: { residualWorktreeCleanup: false } },
  }));
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => config) as never,
      managedWorktrees: (() => managed) as never,
      storageCleanupReport: (() => report) as never,
      residualWorktrees: (() => residuals) as never,
      runStorageCleanup: {
        ...actual.serverEnvironment.runStorageCleanup,
        permissionAtom: () => allowed,
      },
      removeManagedWorktrees: {
        ...actual.serverEnvironment.removeManagedWorktrees,
        permissionAtom: () => allowed,
      },
      restoreManagedWorktrees: {
        ...actual.serverEnvironment.restoreManagedWorktrees,
        permissionAtom: () => allowed,
      },
      removeResidualWorktrees: {
        ...actual.serverEnvironment.removeResidualWorktrees,
        permissionAtom: () => allowed,
      },
    },
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.run) as never,
}));
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => {
    const environments = state.targets.map(({ environmentId, settings }) => ({
      environmentId,
      label: environmentId,
      serverConfig: {
        settings,
        environment: {
          capabilities: {
            storageCleanup: true,
            storageCleanupRun: true,
            settledWorktreeCleanup: true,
            subagentSettledWorktreeCleanup: true,
          },
        },
      },
    }));
    return {
      scope: {
        kind: "all",
        environmentIds: environments.map((entry) => entry.environmentId),
        members: [],
      },
      environment: environments.length === 1 ? environments[0]! : null,
      environments,
      connectedEnvironments: environments,
      groups: [],
      targets: state.targets,
      target: null,
    };
  }) as never,
}));
vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => state.settings) as never,
  useScopedSettingsMixed: () => false,
  useScopedSettingsWriteAllowed: () => true,
  useUpdateScopedSettings: () => state.update,
  useClearScopedSettings: () => vi.fn(),
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsPageContainer: (({ children }: { children: ReactNode }) => children) as never,
  SettingsRow: ({ title, description, status, control, children }) => (
    <div>
      <h3>{title}</h3>
      {description}
      {status && (
        <div
          data-testid={`${title === "Delete old browser artifacts" ? "artifact" : "logs"}-retention-status`}
        >
          {status}
        </div>
      )}
      {control}
      {children}
    </div>
  ),
  SettingResetButton: (() => null) as never,
}));
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: state.toastAdd } };
});

vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));

import { AppRouteModal } from "../AppRouteModal";
import { ManagedWorktreesSettings } from "./ManagedWorktreesSettings";
import { ResidualWorktreesSettings } from "./ResidualWorktreesSettings";
import { StorageCleanupSections } from "./StorageSettings";

function setup() {
  state.settings = {
    ...DEFAULT_SERVER_SETTINGS,
    autoDeleteMergedBranches: false,
    storageCleanup: {
      worktreeKeepWhen: "uncommitted-changes",
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeSubagentSettledAfterDays: null,
      worktreeOnMerge: false,
      worktreeOnDelete: false,
      worktreeUnchanged: false,
      browserArtifactsAfterDays: null,
      logsAfterDays: null,
    },
    projectSettingsOverrides: {},
  };
  state.targets = ["env-a", "env-b"].map((environmentId) => ({
    environmentId,
    settings: state.settings,
  }));
  state.report = null;
  state.managed = [];
  state.run.mockReset();
  state.update.mockReset();
  state.toastAdd.mockReset();
}

function setRetentionValues(
  artifactDays: ReadonlyArray<number | null>,
  logDays: ReadonlyArray<number | null> = artifactDays.map(() => null),
  environmentIds: readonly string[] = ["env-a", "env-b"],
) {
  state.targets = artifactDays.map((browserArtifactsAfterDays, index) => ({
    environmentId: environmentIds[index]!,
    settings: {
      ...state.settings,
      storageCleanup: {
        ...state.settings.storageCleanup,
        browserArtifactsAfterDays,
        logsAfterDays: logDays[index]!,
      },
    },
  }));
  state.settings = state.targets[0]?.settings ?? state.settings;
}

const panel = () => (
  <RegistryProvider>
    <StorageCleanupSections />
  </RegistryProvider>
);
const deleteButton = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("button")).find(
    (button) => button.textContent === "Delete now",
  )!;

const rule = "Delete old browser artifacts";
const ruleSwitch = (screen: Screen) => screen.getByRole("switch", { name: rule });
const daysInput = (screen: Screen) => screen.getByLabelText(`${rule} in days`);
const saves = () => state.update.mock.calls.map(([patch]) => patch.storageCleanup);
const failSave = (index: number) => act(() => state.update.mock.calls[index]?.[1]?.onFailed?.());
const withSavedAge = (days: number) => {
  state.settings = {
    ...state.settings,
    storageCleanup: { ...state.settings.storageCleanup, browserArtifactsAfterDays: days },
  };
};

it.each([
  { locale: "en", one: "day", other: "days" },
  { locale: "zh", one: "天", other: "天" },
])(
  "labels retention ages of 1 and 8 as $one and $other in $locale",
  async ({ locale, one, other }) => {
    setup();
    setRetentionValues([1], [8]);
    await using screen = await render(panel(), { locale });

    const unitBesideAge = (age: string) =>
      Array.from(screen.container.querySelectorAll("input"))
        .find((input) => input.value === age)
        ?.closest('[data-slot="settings-number-stepper"]')
        ?.querySelector('[data-slot="settings-number-stepper-unit"]')?.textContent;
    await expect.poll(() => unitBesideAge("1")).toBe(one);
    expect(unitBesideAge("8")).toBe(other);
  },
);

it("saves a newly enabled retention rule only once its age is committed", async () => {
  setup();
  await using screen = await render(panel());
  await userEvent.click(ruleSwitch(screen));
  expect(state.update).not.toHaveBeenCalled();
  await expect.element(ruleSwitch(screen)).toBeChecked();
  await expect.element(daysInput(screen)).toHaveFocus();

  await userEvent.fill(daysInput(screen), "30");
  await userEvent.keyboard("{Enter}");
  expect(saves()).toEqual([{ browserArtifactsAfterDays: 30 }]);
  await expect.element(daysInput(screen)).toHaveFocus();
  await expect.element(ruleSwitch(screen)).toBeChecked();
});

it("discards an unsaved edit to a saved retention age on Escape without closing Settings", async () => {
  setup();
  withSavedAge(30);
  await using _screen = await render(
    <RegistryProvider>
      <AppRouteModal label="Settings">
        <StorageCleanupSections />
      </AppRouteModal>
    </RegistryProvider>,
    { router: "/settings/storage" },
  );
  const settings = page.getByRole("dialog", { name: "Settings" });
  const input = page.getByLabelText(`${rule} in days`);
  await expect.element(settings).toHaveFocus();

  for (const edit of ["1", "", "+"]) {
    await userEvent.fill(input, edit);
    await userEvent.keyboard("{Escape}");
    await expect.element(settings).toHaveAttribute("data-open");
    await expect.element(input).toHaveValue("30");
    await expect.element(input).toHaveFocus();
    expect(state.update).not.toHaveBeenCalled();
  }

  await userEvent.keyboard("5");
  await expect.element(input).toHaveValue("5");
  await userEvent.keyboard("{Escape}");
  await expect.element(settings).toHaveAttribute("data-open");
  await expect.element(input).toHaveValue("30");
  await expect.element(input).toHaveFocus();
  expect(state.update).not.toHaveBeenCalled();

  const paste = (text: string) =>
    act(() => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      input
        .element()
        .dispatchEvent(
          new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
        );
    });

  await paste("1");
  await expect.element(input).toHaveValue("1");
  await userEvent.keyboard("{Escape}");
  await expect.element(settings).toHaveAttribute("data-open");
  await expect.element(input).toHaveValue("30");
  await expect.element(input).toHaveFocus();
  expect(state.update).not.toHaveBeenCalled();

  await paste("+");
  await expect.element(input).toHaveValue("30");
  await userEvent.keyboard("{Escape}");
  await expect.element(settings).not.toBeInTheDocument();
  expect(state.update).not.toHaveBeenCalled();
});

it("keeps Settings and the typed age open on an IME Escape", async () => {
  setup();
  withSavedAge(30);
  await using _screen = await render(
    <RegistryProvider>
      <AppRouteModal label="Settings">
        <StorageCleanupSections />
      </AppRouteModal>
    </RegistryProvider>,
    { router: "/settings/storage" },
  );
  const settings = page.getByRole("dialog", { name: "Settings" });
  const input = page.getByLabelText(`${rule} in days`);
  await userEvent.fill(input, "5");

  for (const composition of [
    { isComposing: true, keyCode: 27 },
    { isComposing: false, keyCode: 229 },
  ]) {
    await act(() =>
      input.element().dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          ...composition,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    await expect.element(settings).toHaveAttribute("data-open");
    await expect.element(input).toHaveValue("5");
  }
  expect(state.update).not.toHaveBeenCalled();
});

it("saves a stepped first age only once it is committed", async () => {
  setup();
  await using screen = await render(panel());
  await userEvent.click(ruleSwitch(screen));
  await userEvent.click(screen.getByRole("button", { name: `Increase ${rule}` }));
  await userEvent.keyboard("{ArrowUp}");
  await expect.element(daysInput(screen)).toHaveValue("10");
  expect(state.update).not.toHaveBeenCalled();
  await userEvent.keyboard("{Enter}");
  expect(saves()).toEqual([{ browserArtifactsAfterDays: 10 }]);
});

it("does not save the draft age when Enter is pressed on invalid text", async () => {
  setup();
  await using screen = await render(panel());
  await userEvent.click(ruleSwitch(screen));
  await userEvent.fill(daysInput(screen), "+");
  await userEvent.keyboard("{Enter}");
  expect(state.update).not.toHaveBeenCalled();
});

it("switching an edited saved rule off never saves its age afterwards", async () => {
  setup();
  withSavedAge(30);
  await using screen = await render(panel());
  await userEvent.click(daysInput(screen));
  await userEvent.keyboard("{Control>}a{/Control}40");
  await userEvent.click(ruleSwitch(screen));
  await expect.element(ruleSwitch(screen)).not.toBeChecked();
  await userEvent.click(screen.getByRole("heading", { name: rule }));
  expect(saves()).toEqual([{ browserArtifactsAfterDays: null }]);
});

it("returns a newly enabled retention rule to off when its first save fails", async () => {
  setup();
  await using screen = await render(panel());
  await userEvent.click(ruleSwitch(screen));
  await expect.element(daysInput(screen)).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(saves()).toEqual([{ browserArtifactsAfterDays: 8 }]);

  await failSave(0);
  await expect.element(ruleSwitch(screen)).not.toBeChecked();
});

it("keeps a newer pending age open when an older first save fails", async () => {
  setup();
  await using screen = await render(panel());
  await userEvent.click(ruleSwitch(screen));
  for (const age of ["30", "60"]) {
    await userEvent.fill(daysInput(screen), age);
    await userEvent.keyboard("{Enter}");
  }
  expect(saves()).toHaveLength(2);

  await failSave(0);
  await expect.element(daysInput(screen)).toHaveValue("60");
  await expect.element(ruleSwitch(screen)).toBeChecked();
});

it.each(["environment", "project"])(
  "enables cleanup for merged branches at %s scope",
  async (scope) => {
    setup();
    state.settings = {
      ...state.settings,
      ...(scope === "environment"
        ? { autoDeleteMergedBranches: true }
        : {
            projectSettingsOverrides: {
              [ProjectId.make("project")]: { autoDeleteMergedBranches: true },
            },
          }),
    };
    state.targets = state.targets.map((target) => ({ ...target, settings: state.settings }));
    await using screen = await render(panel());
    expect(deleteButton(screen.container).disabled).toBe(false);
  },
);
it("settles mixed retention statuses independently across selected machines", async () => {
  setup();
  using _timers = fakeTimers();
  await using screen = await render(panel());
  const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));

  await advance(300);
  setRetentionValues([8, null], [8, null]);
  await screen.rerender(panel());
  await advance(125);
  await expect.element(screen.getByTestId("artifact-retention-status")).not.toBeInTheDocument();
  await expect.element(screen.getByTestId("logs-retention-status")).not.toBeInTheDocument();
  setRetentionValues([null, null], [8, null]);
  await screen.rerender(panel());
  await advance(8);
  await expect.element(screen.getByTestId("logs-retention-status")).not.toBeInTheDocument();
  await advance(117);
  await expect.element(screen.getByTestId("logs-retention-status")).not.toBeInTheDocument();
  setRetentionValues([null, null]);
  await screen.rerender(panel());
  await advance(300);
  await expect.element(screen.getByTestId("artifact-retention-status")).not.toBeInTheDocument();
  await expect.element(screen.getByTestId("logs-retention-status")).not.toBeInTheDocument();

  setRetentionValues([8, null]);
  await screen.rerender(panel());
  await advance(300);
  await expect
    .element(screen.getByTestId("artifact-retention-status"))
    .toHaveTextContent("Mixed across selected machines");
  await expect.element(screen.getByTestId("logs-retention-status")).not.toBeInTheDocument();

  setRetentionValues([null, null]);
  await screen.rerender(panel());
  await advance(75);
  await expect
    .element(screen.getByTestId("artifact-retention-status"))
    .toHaveTextContent("Mixed across selected machines");
  setRetentionValues([8, null]);
  await screen.rerender(panel());
  await advance(133);
  await expect
    .element(screen.getByTestId("artifact-retention-status"))
    .toHaveTextContent("Mixed across selected machines");
  setRetentionValues([null, null]);
  await screen.rerender(panel());
  await advance(133);
  await expect
    .element(screen.getByTestId("artifact-retention-status"))
    .toHaveTextContent("Mixed across selected machines");
  await advance(117);
  await expect
    .element(screen.getByTestId("artifact-retention-status"))
    .toHaveTextContent("Mixed across selected machines");
  setRetentionValues([8, null]);
  await screen.rerender(panel());
  await advance(300);
  await expect
    .element(screen.getByTestId("artifact-retention-status"))
    .toHaveTextContent("Mixed across selected machines");

  setRetentionValues([8], [null], ["env-c"]);
  await screen.rerender(panel());
  await expect.element(screen.getByTestId("artifact-retention-status")).not.toBeInTheDocument();

  setRetentionValues([null, null], [null, null], ["env-c", "env-d"]);
  await screen.rerender(panel());
  await expect.element(screen.getByTestId("artifact-retention-status")).not.toBeInTheDocument();

  setRetentionValues([null, null], [8, null]);
  await screen.rerender(panel());
  await advance(300);
  await expect.element(screen.getByTestId("artifact-retention-status")).not.toBeInTheDocument();
  await expect
    .element(screen.getByTestId("logs-retention-status"))
    .toHaveTextContent("Mixed across selected machines");
  setRetentionValues([null, null]);
  await screen.rerender(panel());
  await advance(300);
  await expect.element(screen.getByTestId("logs-retention-status")).not.toBeInTheDocument();
});

it("pads the residual worktrees confirmation dialog and supports selecting all cleanable leftovers", async () => {
  setup();
  state.run.mockResolvedValue({ _tag: "Success", value: [] });
  state.residuals = {
    directories: [
      {
        id: "/Users/dev/.t3/worktrees/workspace-1/t3code",
        path: "/Users/dev/.t3/worktrees/workspace-1/t3code",
        fingerprint: "fp-1",
        kind: "worktree",
        bytes: 4096,
        threads: [{ id: ThreadId.make("t-1"), title: "Deleted work", deleted: true }],
        reason: null,
      },
      {
        id: "/Users/dev/.t3/worktrees/workspace-2",
        path: "/Users/dev/.t3/worktrees/workspace-2",
        fingerprint: "fp-2",
        kind: "folder",
        bytes: 0,
        threads: [],
        reason: null,
      },
      {
        id: "/Users/dev/.t3/worktrees/workspace-3/t3code",
        path: "/Users/dev/.t3/worktrees/workspace-3/t3code",
        fingerprint: "fp-3",
        kind: "worktree",
        bytes: 1024,
        threads: [{ id: ThreadId.make("t-3"), title: "Live work", deleted: false }],
        reason: "This directory is still referenced by a thread or its history.",
      },
    ],
    results: [],
  };
  await using screen = await render(
    <RegistryProvider>
      <ResidualWorktreesSettings environmentId={EnvironmentId.make("env-a")} />
    </RegistryProvider>,
  );

  await userEvent.click(screen.getByRole("button", { name: "Clean historical leftovers" }));
  await expect.element(page.getByText("Select cleanable (2)")).toBeVisible();
  await userEvent.click(page.getByText("Select cleanable (2)"));
  await userEvent.click(screen.getByRole("button", { name: "Permanently delete selected (2)" }));

  const dialog = document.querySelector('[data-slot="alert-dialog-popup"]');
  expect(dialog).not.toBeNull();
  const list = dialog!.querySelector("ul");
  expect(list).not.toBeNull();
  const scrollContainer = list!.parentElement!;
  const style = getComputedStyle(scrollContainer);
  expect(Number.parseFloat(style.paddingLeft)).toBeGreaterThanOrEqual(20);
  expect(Number.parseFloat(style.paddingRight)).toBeGreaterThanOrEqual(20);
  expect(Number.parseFloat(style.paddingBottom)).toBeGreaterThanOrEqual(20);

  const dialogRect = dialog!.getBoundingClientRect();
  const firstItemRect = list!.querySelector("li")!.getBoundingClientRect();
  expect(firstItemRect.left - dialogRect.left).toBeGreaterThanOrEqual(20);

  await userEvent.click(page.getByRole("button", { name: "Permanently delete" }));
  expect(state.run).toHaveBeenCalledWith({
    environmentId: EnvironmentId.make("env-a"),
    input: {
      targets: [
        { id: "/Users/dev/.t3/worktrees/workspace-1/t3code", fingerprint: "fp-1" },
        { id: "/Users/dev/.t3/worktrees/workspace-2", fingerprint: "fp-2" },
      ],
    },
  });
});

it("lets the user close the worktree cleanup dialog via the top-right close button and continue in the background", async () => {
  setup();
  let resolveCleanup:
    | ((value: {
        _tag: "Success";
        value: ReadonlyArray<{ id: string; outcome: "removed"; detail: string }>;
      }) => void)
    | null = null;
  state.run.mockImplementation(
    () =>
      new Promise((resolve) => {
        resolveCleanup = resolve;
      }),
  );
  state.residuals = {
    directories: [
      {
        id: "/Users/dev/.t3/worktrees/workspace-bg/t3code",
        path: "/Users/dev/.t3/worktrees/workspace-bg/t3code",
        fingerprint: "fp-bg",
        kind: "worktree",
        bytes: 4096,
        threads: [],
        reason: null,
      },
    ],
    results: [],
  };

  await using screen = await render(
    <RegistryProvider>
      <ResidualWorktreesSettings environmentId={EnvironmentId.make("env-a")} />
    </RegistryProvider>,
  );

  await userEvent.click(screen.getByRole("button", { name: "Clean historical leftovers" }));
  await expect.element(page.getByText("Select cleanable (1)")).toBeVisible();
  await userEvent.click(page.getByText("Select cleanable (1)"));
  await userEvent.click(screen.getByRole("button", { name: "Permanently delete selected (1)" }));

  const closeButton = page.getByRole("button", { name: "Close" });
  await expect.element(closeButton).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "Permanently delete" }));
  await expect.element(page.getByRole("button", { name: "Cleaning..." })).toBeDisabled();
  await expect.element(page.getByRole("button", { name: "Continue in background" })).toBeEnabled();

  await userEvent.click(closeButton);
  await expect.element(page.getByRole("button", { name: "Cleaning..." })).not.toBeInTheDocument();
  await expect.element(screen.getByText("Cleaning worktrees in the background...")).toBeVisible();

  resolveCleanup!({
    _tag: "Success",
    value: [
      {
        id: "/Users/dev/.t3/worktrees/workspace-bg/t3code",
        outcome: "removed",
        detail: "Removed.",
      },
    ],
  });
  await expect
    .element(screen.getByText("Cleaning worktrees in the background..."))
    .not.toBeInTheDocument();
  expect(state.toastAdd).toHaveBeenCalledWith(
    expect.objectContaining({ type: "info", title: "Cleaning worktrees in the background" }),
  );
  expect(state.toastAdd).toHaveBeenCalledWith(
    expect.objectContaining({ type: "success", title: "Worktree cleanup finished" }),
  );
});

it("keeps managed worktree cleanup running and notifies even if settings closes before completion", async () => {
  setup();
  state.targets = [{ environmentId: "env-a", settings: state.settings }];
  let resolveCleanup:
    | ((value: {
        _tag: "Success";
        value: ReadonlyArray<{ id: string; outcome: "removed"; detail: string }>;
      }) => void)
    | null = null;
  state.run.mockImplementation(
    () =>
      new Promise((resolve) => {
        resolveCleanup = resolve;
      }),
  );
  state.managed = [
    {
      id: "group-1",
      fingerprint: "fp-1",
      actions: { remove: true, restore: false },
      projectId: ProjectId.make("project-1"),
      projectTitle: "beidou",
      title: "Cleanup target group",
      threads: [{ id: ThreadId.make("t-1"), title: "Cleanup target group" }],
      resources: [
        {
          path: "/Users/dev/.t3/worktrees/workspace-1/beidou",
          name: "beidou",
          branch: "feature/test",
          present: true,
          inspection: "linked",
          branchSource: "git",
          ignoredFiles: true,
        },
      ],
      status: "ready",
      recoveryPending: false,
      reason: null,
    },
  ];

  const screen = await render(
    <RegistryProvider>
      <ManagedWorktreesSettings />
    </RegistryProvider>,
  );

  await userEvent.click(screen.getByRole("button", { name: "Clean worktrees" }));
  await expect.element(page.getByRole("button", { name: "Close" })).toBeVisible();

  const ignoredCheckbox = page.getByRole("checkbox", { name: /Also delete ignored files/ });
  await userEvent.click(ignoredCheckbox);
  await userEvent.click(page.getByRole("button", { name: "Clean 1 groups (1 worktrees)" }));
  await expect.element(ignoredCheckbox).toBeDisabled();
  await expect.element(page.getByRole("button", { name: "Continue in background" })).toBeEnabled();

  // Simulate closing the whole Settings view directly without clicking the modal's Close button.
  await screen.unmount();

  resolveCleanup!({
    _tag: "Success",
    value: [
      {
        id: "group-1",
        outcome: "removed",
        detail: "Worktrees removed. Branches and thread history retained.",
      },
    ],
  });
  await vi.waitFor(() => {
    expect(state.toastAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "success",
        title: "Worktree cleanup finished",
        description: "1 items removed",
      }),
    );
  });

  // Re-opening Settings still shows the completed cleanup results.
  await using remounted = await render(
    <RegistryProvider>
      <ManagedWorktreesSettings />
    </RegistryProvider>,
  );
  await expect
    .element(remounted.getByText(/Worktrees removed\. Branches and thread history retained\./))
    .toBeVisible();
});
