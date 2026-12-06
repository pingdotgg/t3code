import { BearerConnectionTarget } from "@l3tools/client-runtime/connection";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type DesktopUpdateState,
} from "@l3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import type { useProviderUpdates } from "../ProviderUpdatesAction";
import type { useServerUpdateCandidates } from "../ServerUpdatesDialog";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { SidebarUpdatePill } from "./SidebarUpdatePill";

const mocks = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    isElectron: true,
    update: null as DesktopUpdateState | null,
    candidates: [] as ReturnType<typeof useServerUpdateCandidates>,
    offline: false,
    providerMachines: [] as ReturnType<typeof useProviderUpdates>["machines"],
    updateProvider: vi.fn(),
    updateServer: vi.fn(),

    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    notify: () => {
      for (const listener of listeners) listener();
    },
  };
});
vi.mock("../../state/desktopUpdate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/desktopUpdate")>()),
  useDesktopUpdateState: (await import("react")).useSyncExternalStore.bind(
    null,
    mocks.subscribe,
    () => mocks.update,
  ),
}));
vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../env")>()),
  get isElectron() {
    return mocks.isElectron;
  },
}));
vi.mock(import("../ServerUpdatesDialog"), async (original) => ({
  ...(await original()),
  useServerUpdateCandidates: () => mocks.candidates,
}));
vi.mock(import("../ServerUpdateAction"), async (original) => ({
  ...(await original()),
  useServerUpdate: () => mocks.updateServer,
}));
vi.mock(import("../ProviderUpdatesAction"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useProviderUpdates: () => ({
      machines: mocks.providerMachines,
      updateAll: async () => [],
      updateOne: mocks.updateProvider,
    }),
  };
});
vi.mock(import("~/state/environments"), async (original) => {
  const environmentId = EnvironmentId.make("offline");
  const label = "Offline server";
  const target = new BearerConnectionTarget({ environmentId, label, connectionId: "offline" });
  return {
    ...(await original()),
    useEnvironments: () => ({
      isReady: true,
      networkStatus: "online",
      presentationById: new Map(),
      environments: mocks.offline
        ? [
            {
              environmentId,
              label,
              displayUrl: null,
              entry: { target, profile: Option.none(), enabled: true },
              connection: { phase: "offline", error: null, traceId: null },
              serverConfig: null,
              refusedRouteIds: [],
            },
          ]
        : [],
    }),
  };
});
function availableUpdate(releaseNotes: DesktopUpdateState["releaseNotes"]): DesktopUpdateState {
  return {
    enabled: true,
    status: "available",
    channel: "latest",
    currentVersion: "0.0.49",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: "0.0.50",
    downloadedVersion: null,
    releaseNotes,
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

const RELEASE_NOTES: DesktopUpdateState["releaseNotes"] = [
  { version: "0.0.50", items: ["Faster sidebar."], totalItems: 1 },
];

function setup(update: DesktopUpdateState | null) {
  mocks.update = update;
  mocks.candidates = [];
  mocks.offline = false;
  mocks.updateServer.mockReset();
  mocks.providerMachines = [];
  mocks.updateProvider.mockReset();
}

function publish(update: DesktopUpdateState | null) {
  return act(() => {
    mocks.update = update;
    mocks.notify();
  });
}

const releaseNotes = () => document.querySelector('[aria-label="Update release notes"]');

describe("SidebarUpdatePill release notes", () => {
  it("closes when the release notes stop applying", async () => {
    setup(availableUpdate(RELEASE_NOTES));
    await using _screen = await render(<SidebarUpdatePill />);
    await userEvent.tab();
    await vi.waitFor(() => expect(releaseNotes()).not.toBeNull());

    await publish(availableUpdate([]));
    await vi.waitFor(() => expect(releaseNotes()).toBeNull());
  });

  it("opens when release notes arrive while the trigger has keyboard focus", async () => {
    setup(availableUpdate([]));
    await using _screen = await render(<SidebarUpdatePill />);
    await userEvent.tab();
    expect(releaseNotes()).toBeNull();

    await publish(
      availableUpdate([
        {
          version: "0.0.50",
          items: ["**One-time tasks.** Pick a date."],
          totalItems: 1,
          stats: "3 changes from 2 contributors",
          footer: "Plus 2 more bug fixes.",
        },
      ]),
    );
    await expect.element(page.getByText("One-time tasks.", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Plus 2 more bug fixes.")).toBeVisible();
  });

  it("names the app update and its age", async () => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-01T22:30:00Z"));
    setup({
      ...availableUpdate([{ ...RELEASE_NOTES[0]!, releasedAt: "2026-12-01T17:25:38.754Z" }]),
      status: "downloaded",
      downloadedVersion: "0.0.50",
    });
    await using _screen = await render(<SidebarUpdatePill />);
    await userEvent.tab();

    await expect.element(page.getByText("Update ready to install")).toBeVisible();
    await expect.element(page.getByText("0.0.50 · 5h ago")).toBeVisible();
  });
});

describe("SidebarUpdatePill update everything", () => {
  function setupFleet(state: DesktopUpdateState) {
    setup(state);
    mocks.offline = true;
    const environment = { environmentId: EnvironmentId.make("remote"), label: "Remote server" };
    mocks.candidates = [{ environment, offer: { kind: "available", version: "0.0.50" } }];
    return environment;
  }

  it("lists offline servers and retries a failed server before restarting the app", async () => {
    const state = availableUpdate([]);
    const environment = setupFleet(state);
    const driver = ProviderDriverKind.make("codex");
    const instanceId = ProviderInstanceId.make("codex");
    const candidate = {
      instanceId,
      driver,
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-10-21T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
      versionAdvisory: {
        status: "behind_latest",
        currentVersion: "1.0.0",
        latestVersion: "1.1.0",
        updateCommand: "npm install -g @openai/codex",
        canUpdate: true,
        checkedAt: "2026-10-21T00:00:00.000Z",
        message: "Update available.",
      },
    } satisfies NonNullable<(typeof mocks.providerMachines)[number]>["candidates"][number];
    mocks.providerMachines = [{ ...environment, candidates: [candidate] }];
    mocks.updateProvider.mockResolvedValue({
      environmentId: environment.environmentId,
      machineLabel: environment.label,
      driver,
      instanceId,
      result: AsyncResult.success({
        providers: [{ ...candidate, updateState: { status: "succeeded" } }],
      }),
    });
    mocks.updateServer.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const downloadUpdate = vi.fn().mockResolvedValue({ accepted: true, completed: true, state });
    const installUpdate = vi.fn().mockResolvedValue({ accepted: true, completed: true, state });
    using _bridge = {
      [Symbol.dispose]: () => vi.unstubAllGlobals(),
    };
    vi.stubGlobal("desktopBridge", {
      downloadUpdate,
      installUpdate,
      getUpdateState: async () => state,
      onUpdateState: () => () => {},
      getLocalEnvironmentEnabled: () => false,
      getLocalEnvironmentBootstraps: () => [],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText("Offline server")).toBeVisible();
    await expect.element(dialog.getByText("Unavailable", { exact: true })).toBeVisible();
    await expect.element(dialog.getByText("L3 Code")).toBeVisible();
    await expect.element(dialog.getByText("Remote server · Codex")).toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: "Update all" }));
    await userEvent.click(dialog.getByRole("button", { name: "Retry" }));
    await expect.element(dialog.getByText("Updated to 0.0.50.")).toBeVisible();
    expect(mocks.updateServer.mock.calls).toEqual([
      [environment, "0.0.50"],
      [environment, "0.0.50"],
    ]);
    expect(installUpdate).not.toHaveBeenCalled();

    await userEvent.click(dialog.getByRole("button", { name: "Update all" }));
    await vi.waitFor(() => expect(installUpdate).toHaveBeenCalledOnce());
    expect(downloadUpdate).toHaveBeenCalledOnce();
    expect(mocks.updateProvider).toHaveBeenCalledOnce();
    expect(mocks.updateProvider).toHaveBeenCalledBefore(mocks.updateServer);
    expect(mocks.updateServer).toHaveBeenCalledTimes(2);
  });

  it("offers the pinned manual release link beside an automatic server update", async () => {
    setupFleet({
      ...availableUpdate([]),
      enabled: false,
      status: "disabled",
      availableVersion: null,
      manualUpdate: true,
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect
      .element(page.getByRole("dialog").getByRole("link", { name: "Update manually" }))
      .toHaveAttribute("href", "https://github.com/luinbytes/l3code/releases");
  });
});
