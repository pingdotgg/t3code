import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type LabServantAction,
  type LabServantEnabledSnapshot,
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
import { LabServantPreferences } from "./LabServantPreferences";

it("opens the selected environment's site and login page in the configured browser", async () => {
  state.act.mockReset().mockResolvedValue(null);
  state.snapshot = {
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
  };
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

it("saves the browser selected in LabServant preferences", async () => {
  state.update.mockReset();
  await using screen = await render(<LabServantPreferences environmentId={serverId} />);
  const browser = screen.getByRole("combobox", { name: "Browser" });
  await expect.element(browser).toHaveTextContent("System default");
  await userEvent.click(browser);
  await userEvent.click(page.getByRole("option", { name: "Google Chrome" }));
  expect(state.update).toHaveBeenCalledWith({ labservant: { browser: "chrome" } });
});
