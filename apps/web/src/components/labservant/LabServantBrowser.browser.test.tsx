import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type LabServantAction,
  type LabServantEnabledSnapshot,
  ThreadId,
} from "@t3tools/contracts";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";
import type { ScopedSettingsPatch } from "../settings/scopedSettings";

const state = vi.hoisted(() => ({
  act: vi.fn<(action: LabServantAction) => Promise<null>>(),
  update: vi.fn<(patch: ScopedSettingsPatch) => void>(),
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
}));
vi.mock(import("../settings/useScopedSettings"), async (original) => ({
  ...(await original()),
  useUpdateScopedSettings: () => state.update,
}));
vi.mock(import("../settings/settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsRow: ({ control }: { control?: ReactNode }) => <div>{control}</div>,
}));

import { LabServantEnvironmentSections } from "./environment/LabServantEnvironmentSections";
import { LabServantPanel } from "./LabServantPanel";
import { LabServantPreferences } from "./LabServantPreferences";

function makeSnapshot() {
  return {
    enabled: true,
    configured: { ok: true },
    capabilities: {
      platform: "darwin",
      herd: true,
      tablePlus: false,
      finder: true,
      mysqlClient: false,
      clone: "copy",
    },
    importNeeded: false,
    source: { path: "/work/source", ready: true },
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
      },
    ],
    jobs: [],
    tasks: [],
  } satisfies LabServantEnabledSnapshot;
}

it("opens the selected environment's site and login page in the configured browser", async () => {
  state.act.mockReset().mockResolvedValue(null);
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

it("launches a ready environment from its row without selecting it", async () => {
  state.act.mockReset().mockResolvedValue(null);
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
  const selectGhent = list.getByRole("button", { name: /ready ghent$/i });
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

it("starts on each chat's own checkout and keeps navigation local to that chat", async () => {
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
