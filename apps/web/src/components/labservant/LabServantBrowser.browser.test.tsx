import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  LABSERVANT_SOURCE_TARGET,
  type LabServantAction,
  type LabServantActionResult,
  type LabServantEnabledSnapshot,
  type LabServantQuery,
  ThreadId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";
import type { ScopedSettingsPatch } from "../settings/scopedSettings";

const state = vi.hoisted(() => ({
  act: vi.fn<(action: LabServantAction) => Promise<LabServantActionResult | null>>(),
  read: vi.fn<(query: LabServantQuery) => Promise<unknown>>(),
  update: vi.fn<(patch: ScopedSettingsPatch) => void>(),
  openUrlInPreview: vi.fn<(input: { readonly url: string }) => Promise<unknown>>(),
  snapshot: null as LabServantEnabledSnapshot | null,
}));

const serverId = EnvironmentId.make("labservant-server");
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() =>
    new Map([
      [
        serverId,
        {
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            labservant: { ...DEFAULT_SERVER_SETTINGS.labservant, enabled: true, browser: "chrome" },
          },
        },
      ],
    ])) as never,
}));
vi.mock(import("./labservantState"), async (original) => ({
  ...(await original()),
  useLabServantEnvironmentIds: () => [serverId],
  useLabServantSnapshot: () => ({
    data: state.snapshot,
    dataUpdatedAt: 0,
    error: null,
    failure: null,
    isPending: false,
    isSuccess: true,
    refresh: () => {},
  }),
}));
vi.mock(import("./environment/useLabServantCommands"), async (original) => ({
  ...(await original()),
  useLabServantAct: () => ({ canAct: true, act: state.act }),
  useLabServantRead: (() => ({ canRead: true, read: state.read })) as never,
}));
vi.mock(import("../settings/useScopedSettings"), async (original) => ({
  ...(await original()),
  useUpdateScopedSettings: () => state.update,
}));
vi.mock(import("../../browser/openFileInPreview"), async (original) => ({
  ...(await original()),
  openUrlInPreview: ((input: { readonly url: string }) => state.openUrlInPreview(input)) as never,
}));
vi.mock(import("../settings/settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsRow: ({ control }: { control?: ReactNode }) => <div>{control}</div>,
}));

import { LabServantEnvironmentSections } from "./environment/LabServantEnvironmentSections";
import { LabServantPanel } from "./LabServantPanel";
import { LabServantPreferences } from "./LabServantPreferences";

function makeSnapshot(): LabServantEnabledSnapshot {
  return {
    enabled: true,
    configured: { ok: true },
    capabilities: {
      platform: "darwin",
      herd: true,
      tablePlus: true,
      finder: true,
      mysqlClient: false,
      clone: "copy",
    },
    importNeeded: false,
    source: {
      path: "/work/source",
      ready: true,
      siteUrl: "https://labservant.test",
      git: { branch: "master", head: "abc1234", changedFiles: 0, ahead: 0, behind: 0 },
    },
    environments: [
      {
        id: "ghent",
        name: "labservant.ghent",
        path: "/work/labservant.ghent",
        client: "acme",
        status: "ready",
        createdAt: "2026-11-01T10:00:00.000Z",
        linked: true,
        siteUrl: "https://labservant.ghent.test",
        database: "ghent",
        testDatabase: "ghent_test",
        otherOwnedDatabases: [],
        cloneProfile: "development",
        pinned: false,
        notes: "",
        git: { branch: "feature-x", head: "def5678", changedFiles: 0, ahead: 1, behind: 2 },
      },
    ],
    jobs: [],
    tasks: [
      {
        id: "pest",
        label: "Run Pest suite",
        description: "Runs the backend feature tests",
        group: "tests",
      },
    ],
  };
}

it("opens the selected environment's site and login page in the configured browser", async () => {
  state.act.mockReset().mockResolvedValue(null);
  state.read.mockReset().mockResolvedValue(null);
  state.snapshot = makeSnapshot();
  await using screen = await render(
    <LabServantEnvironmentSections environmentId={serverId} target="ghent" />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Open in Chrome" }));
  expect(state.act).toHaveBeenLastCalledWith({
    _tag: "openInBrowser",
    environmentId: "ghent",
    login: false,
  });
  await userEvent.click(screen.getByRole("button", { name: "Log in", exact: true }));
  expect(state.act).toHaveBeenLastCalledWith({
    _tag: "openInBrowser",
    environmentId: "ghent",
    login: true,
  });
});

it("opens the source checkout's site and login page from both sidebar row and detail header", async () => {
  state.act.mockReset().mockResolvedValue(null);
  state.read.mockReset().mockResolvedValue(null);
  state.snapshot = makeSnapshot();
  await using screen = await render(
    <div className="w-[900px]">
      <LabServantPanel
        threadRef={scopeThreadRef(serverId, ThreadId.make("chat-source-launch"))}
        workspaceRoot="/work/source"
        visible
        onOpenTerminal={null}
      />
    </div>,
  );
  const list = screen.getByRole("navigation", { name: "LabServant environments" });
  await userEvent.click(list.getByRole("button", { name: "Open Source checkout in Chrome" }));
  expect(state.act).toHaveBeenLastCalledWith({
    _tag: "openInBrowser",
    environmentId: LABSERVANT_SOURCE_TARGET,
    login: false,
  });
  await userEvent.click(list.getByRole("button", { name: "Log in to Source checkout" }));
  expect(state.act).toHaveBeenLastCalledWith({
    _tag: "openInBrowser",
    environmentId: LABSERVANT_SOURCE_TARGET,
    login: true,
  });

  const detail = screen.getByRole("region", { name: "Source checkout" });
  await userEvent.click(detail.getByRole("button", { name: "Open in Chrome" }));
  expect(state.act).toHaveBeenLastCalledWith({
    _tag: "openInBrowser",
    environmentId: LABSERVANT_SOURCE_TARGET,
    login: false,
  });
  await userEvent.click(detail.getByRole("button", { name: "Log in", exact: true }));
  expect(state.act).toHaveBeenLastCalledWith({
    _tag: "openInBrowser",
    environmentId: LABSERVANT_SOURCE_TARGET,
    login: true,
  });
  await userEvent.click(detail.getByRole("button", { name: "Update source" }));
  expect(state.act).toHaveBeenLastCalledWith({ _tag: "source.update" });
});

it("launches a ready environment from its row without selecting it", async () => {
  state.act.mockReset().mockResolvedValue(null);
  state.read.mockReset().mockResolvedValue(null);
  const snapshot = makeSnapshot();
  const ghent = snapshot.environments[0]!;
  const kyoto = {
    ...ghent,
    id: "kyoto",
    name: "labservant.kyoto",
    path: "/work/labservant.kyoto",
    siteUrl: "https://labservant.kyoto.test",
  };
  state.snapshot = { ...snapshot, environments: [ghent, kyoto] };
  await using screen = await render(
    <div className="w-[360px]">
      <LabServantPanel
        threadRef={scopeThreadRef(serverId, ThreadId.make("chat-list-launch"))}
        workspaceRoot={null}
        visible
        onOpenTerminal={null}
      />
    </div>,
  );
  const list = screen.getByRole("navigation", { name: "LabServant environments" });
  const selectGhent = list.getByRole("button", { name: /ready ghent/i });
  const open = list.getByRole("button", { name: "Open labservant.kyoto in Chrome" });
  const login = list.getByRole("button", { name: "Log in to labservant.kyoto" });
  await expect.element(selectGhent).toHaveAttribute("aria-current", "true");
  await userEvent.click(open);
  expect(state.act).toHaveBeenNthCalledWith(1, {
    _tag: "openInBrowser",
    environmentId: "kyoto",
    login: false,
  });
  await userEvent.tab();
  await expect.element(login).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(state.act).toHaveBeenNthCalledWith(2, {
    _tag: "openInBrowser",
    environmentId: "kyoto",
    login: true,
  });
  await expect.element(selectGhent).toHaveAttribute("aria-current", "true");
});

it("shows inline Health fixes, omits Node Unknown in Herd, shows Logs error badge, inline Git buttons, and Tasks tab", async () => {
  state.act.mockReset().mockResolvedValue(null);
  state.read.mockReset().mockImplementation(async (query) => {
    if (query._tag === "herd") {
      return {
        _tag: "herd",
        diagnostics: {
          available: true,
          linked: true,
          secured: true,
          isolatedPhp: "8.4",
          url: "https://labservant.ghent.test",
          site: { node: "Unknown", artisanDev: false },
          problems: [],
        },
      };
    }
    if (query._tag === "gitDetails") {
      return { _tag: "gitDetails", commits: [], changes: [] };
    }
    return null;
  });
  const base = makeSnapshot();
  const ghent = {
    ...base.environments[0]!,
    dev: { status: "running" as const, externalProcesses: 0 },
    health: {
      checkedAt: "2026-11-01T10:00:00.000Z",
      pendingMigrations: 2,
      unknownMigrations: 0,
      unknownNames: [],
      errorsLastHour: 4,
      vite: "http://127.0.0.1:5173",
      envMissing: 0,
      anonymized: true,
      telescope: false,
      debugbar: false,
      databaseBytes: 1024,
      testDatabaseBytes: 512,
      problems: [],
    },
  };
  state.snapshot = { ...base, environments: [ghent] };
  await using screen = await render(
    <LabServantEnvironmentSections environmentId={serverId} target="ghent" />,
  );

  // Logs tab carries the error count badge.
  await expect.element(screen.getByRole("tab", { name: /Logs\s*4/ })).toBeVisible();

  // Health tab renders inline action buttons and Herd omits "Node Unknown".
  await expect.element(screen.getByText("Herd site PHP 8.4 · HTTPS")).toBeVisible();
  expect(page.getByText(/Node Unknown/i).query()).toBeNull();
  expect(state.read).toHaveBeenCalledWith({ _tag: "herd", environmentId: "ghent" });

  await userEvent.click(screen.getByRole("button", { name: "Run migrations" }));
  expect(state.act).toHaveBeenLastCalledWith({
    _tag: "environment.routine",
    target: "ghent",
    routine: "migrate",
  });
  await userEvent.click(screen.getByRole("button", { name: "Stop", exact: true }));
  expect(state.act).toHaveBeenLastCalledWith({
    _tag: "dev",
    environmentId: "ghent",
    op: "stop",
  });

  // Git tab renders visible inline buttons without an overflow menu.
  await userEvent.click(screen.getByRole("tab", { name: "Git" }));
  await userEvent.click(screen.getByRole("button", { name: "Fetch" }));
  expect(state.act).toHaveBeenLastCalledWith({
    _tag: "git",
    environmentId: "ghent",
    op: "fetch",
  });
  await expect.element(screen.getByRole("button", { name: "Merge master" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Back to master" })).toBeVisible();

  // Tasks & tools tab exposes Laravel routines and one-click project tasks.
  await userEvent.click(screen.getByRole("tab", { name: "Tasks & tools" }));
  await expect.element(screen.getByText("Run Pest suite")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Run", exact: true }));
  expect(state.act).toHaveBeenLastCalledWith({
    _tag: "task",
    target: "ghent",
    taskId: "pest",
  });
});

it("opens Settings automatically on a failed environment so Remove environment is immediately visible", async () => {
  state.act.mockReset().mockResolvedValue(null);
  state.read.mockReset().mockResolvedValue(null);
  const base = makeSnapshot();
  state.snapshot = {
    ...base,
    environments: [{ ...base.environments[0]!, status: "failed" }],
  };
  await using screen = await render(
    <LabServantEnvironmentSections environmentId={serverId} target="ghent" />,
  );
  await expect
    .element(screen.getByRole("tab", { name: "Settings" }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(screen.getByRole("button", { name: "Remove environment…" })).toBeVisible();
});

it("starts on each chat's own checkout and keeps navigation local to that chat", async () => {
  state.read.mockReset().mockResolvedValue(null);
  const snapshot = makeSnapshot();
  const ghent = snapshot.environments[0]!;
  const kyoto = {
    ...ghent,
    id: "kyoto",
    name: "labservant.kyoto",
    path: "/work/labservant.kyoto",
    siteUrl: "https://labservant.kyoto.test",
  };
  state.snapshot = { ...snapshot, environments: [ghent, kyoto] };
  const panel = (checkout: typeof ghent) => (
    <LabServantPanel
      threadRef={scopeThreadRef(serverId, ThreadId.make(`chat-${checkout.id}`))}
      workspaceRoot={checkout.path}
      visible
      onOpenTerminal={null}
    />
  );
  await using screen = await render(panel(ghent));
  await expect.element(screen.getByRole("heading", { name: ghent.name })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "LabServant preferences" }));
  await expect.element(screen.getByRole("combobox", { name: "Browser" })).toBeVisible();

  await screen.rerender(panel(kyoto));
  await expect.element(screen.getByRole("heading", { name: kyoto.name })).toBeVisible();

  await screen.rerender(panel(ghent));
  await expect.element(screen.getByRole("combobox", { name: "Browser" })).toBeVisible();
});

it("saves the browser selected in LabServant preferences", async () => {
  state.update.mockReset();
  await using screen = await render(<LabServantPreferences environmentId={serverId} />);
  const browser = screen.getByRole("combobox", { name: "Browser" });
  await expect.element(browser).toHaveTextContent("System default");
  await userEvent.click(browser);
  await userEvent.click(page.getByRole("option", { name: "Google Chrome" }));
  expect(state.update).toHaveBeenCalledWith({ labservant: { browser: "chrome" } });
});

it("opens a signed login page in built-in preview for a selected checkout different from the thread's own", async () => {
  const signedUrl = "https://labservant.kyoto.test/login?signature=abc123";
  state.act.mockReset().mockResolvedValue({ _tag: "url", url: signedUrl });
  state.read.mockReset().mockResolvedValue(null);
  state.openUrlInPreview.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  const snapshot = makeSnapshot();
  const ghent = snapshot.environments[0]!;
  const kyoto = {
    ...ghent,
    id: "kyoto",
    name: "labservant.kyoto",
    path: "/work/labservant.kyoto",
    siteUrl: "https://labservant.kyoto.test",
  };
  state.snapshot = { ...snapshot, environments: [ghent, kyoto] };
  const threadRef = scopeThreadRef(serverId, ThreadId.make("chat-ghent-preview-login"));
  await using screen = await render(
    <div className="w-[900px]">
      <LabServantPanel
        threadRef={threadRef}
        workspaceRoot={ghent.path}
        visible
        onOpenTerminal={null}
      />
    </div>,
  );
  const list = screen.getByRole("navigation", { name: "LabServant environments" });
  await userEvent.click(list.getByRole("button", { name: /ready kyoto/i }));
  const detail = screen.getByRole("region", { name: "labservant.kyoto" });
  await userEvent.click(detail.getByRole("button", { name: "Preview login" }));

  expect(state.act).toHaveBeenLastCalledWith({
    _tag: "loginLink",
    environmentId: "kyoto",
  });
  await expect
    .poll(() => state.openUrlInPreview.mock.calls.at(-1)?.[0])
    .toMatchObject({ threadRef, url: signedUrl });
});

it("uses client-side site open and signed login with an 'Open site' label on Linux", async () => {
  const signedUrl = "https://labservant.ghent.test/login?signature=linux123";
  state.act.mockReset().mockResolvedValue({ _tag: "url", url: signedUrl });
  state.read.mockReset().mockResolvedValue(null);
  state.openUrlInPreview.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  const base = makeSnapshot();
  state.snapshot = {
    ...base,
    capabilities: {
      ...base.capabilities,
      platform: "linux",
      herd: false,
      tablePlus: false,
      finder: false,
    },
  };
  const threadRef = scopeThreadRef(serverId, ThreadId.make("chat-linux-launch"));
  await using screen = await render(
    <div className="w-[900px]">
      <LabServantPanel
        threadRef={threadRef}
        workspaceRoot="/work/labservant.ghent"
        visible
        onOpenTerminal={null}
      />
    </div>,
  );

  const list = screen.getByRole("navigation", { name: "LabServant environments" });
  expect(list.getByRole("button", { name: "Open labservant.ghent in Chrome" }).query()).toBeNull();
  await userEvent.click(list.getByRole("button", { name: "Open labservant.ghent site" }));
  await expect
    .poll(() => state.openUrlInPreview.mock.calls.at(-1)?.[0])
    .toMatchObject({ threadRef, url: "https://labservant.ghent.test" });

  const detail = screen.getByRole("region", { name: "labservant.ghent" });
  expect(detail.getByRole("button", { name: "Open in Chrome" }).query()).toBeNull();
  const openSite = detail.getByRole("button", { name: "Open site", exact: true });
  await expect.element(openSite).toBeVisible();
  await expect.element(openSite).not.toHaveAttribute("aria-disabled", "true");

  const logIn = detail.getByRole("button", { name: "Log in", exact: true });
  await expect.element(logIn).not.toHaveAttribute("aria-disabled", "true");
  await userEvent.click(logIn);

  expect(state.act).toHaveBeenLastCalledWith({
    _tag: "loginLink",
    environmentId: "ghent",
  });
  await expect
    .poll(() => state.openUrlInPreview.mock.calls.at(-1)?.[0])
    .toMatchObject({ threadRef, url: signedUrl });
});
