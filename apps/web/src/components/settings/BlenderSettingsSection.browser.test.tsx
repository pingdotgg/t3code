import { EnvironmentId, type BlenderStatus } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";

const forge = EnvironmentId.make("forge");
const pi = EnvironmentId.make("pi-5");

const state = vi.hoisted(() => ({
  statuses: new Map<string, BlenderStatus>(),
  writable: new Set<string>(),
  settings: new Map<string, { enabled: boolean; executablePath: string }>(),
  calls: [] as Array<{ readonly command: string; readonly value: unknown }>,
}));

vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    scope: { kind: "environments" },
    connectedEnvironments: [forge, pi].map((environmentId) => ({
      environmentId,
      label: environmentId,
      serverConfig: { settings: { blender: state.settings.get(environmentId) } },
    })),
  })) as never,
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsRow: (({ title, description, control, children }: Record<string, ReactNode>) => (
    <div>
      <div>{title}</div>
      <div>{description}</div>
      {control}
      {children}
    </div>
  )) as never,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: () => forge,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: ((environmentId: string) => state.writable.has(environmentId)) as never,
}));
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      blenderStatus: ((target: { environmentId: string }) => target.environmentId) as never,
      blenderDetect: { label: "detect" } as never,
      updateSettings: { label: "settings" } as never,
    },
  };
});
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((environmentId: string) => ({
    data: state.statuses.get(environmentId) ?? null,
    error: null,
    refresh: () => undefined,
  })) as never,
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { label: string }) => async (value: unknown) => {
    state.calls.push({ command: command.label, value });
  }) as never,
}));

import { BlenderSettingsSection } from "./BlenderSettingsSection";

describe("BlenderSettingsSection", () => {
  it("lists each environment with what it detected and saves each one's own toggle", async () => {
    state.settings.set(forge, { enabled: true, executablePath: "" });
    state.settings.set(pi, { enabled: false, executablePath: "" });
    state.statuses.set(forge, {
      _tag: "Available",
      executablePath: "/usr/local/bin/blender",
      source: "path",
      version: "5.2.3 LTS",
    });
    state.statuses.set(pi, { _tag: "Disabled" });
    state.writable = new Set([forge, pi]);
    state.calls = [];
    await using _screen = await render(<BlenderSettingsSection />, { router: false });

    await expect.element(page.getByText("This environment")).toBeVisible();
    await expect
      .element(page.getByText("Blender 5.2.3 LTS · /usr/local/bin/blender"))
      .toBeVisible();
    await expect
      .element(page.getByRole("textbox", { name: "Blender executable on forge" }))
      .toHaveAttribute("placeholder", "Executable override: auto-detect");
    await expect
      .element(page.getByText("Blender not found. Needs 4.2 LTS or newer."))
      .toBeVisible();
    // Nothing to run on pi-5 until a path is set.
    await expect
      .element(page.getByRole("switch", { name: "Blender previews on pi-5" }))
      .toBeDisabled();
    await userEvent.click(page.getByRole("button", { name: "Set path" }));
    await expect
      .element(page.getByRole("textbox", { name: "Blender executable on pi-5" }))
      .toBeVisible();

    await userEvent.click(page.getByRole("switch", { name: "Blender previews on forge" }));
    expect(state.calls).toEqual([
      {
        command: "settings",
        value: { environmentId: forge, input: { patch: { blender: { enabled: false } } } },
      },
    ]);
    await userEvent.click(page.getByRole("button", { name: "Detect" }));
    expect(state.calls.at(-1)).toEqual({
      command: "detect",
      value: { environmentId: forge, input: { refresh: true } },
    });
  });

  it("keeps a read-only connection from changing an environment's Blender setting", async () => {
    state.settings.set(forge, { enabled: false, executablePath: "" });
    state.statuses.set(forge, {
      _tag: "Disabled",
      executablePath: "/usr/local/bin/blender",
      version: "5.2.3 LTS",
    });
    state.writable = new Set();
    await using _screen = await render(<BlenderSettingsSection />, { router: false });
    await expect
      .element(page.getByRole("switch", { name: "Blender previews on forge" }))
      .toBeDisabled();
  });
});
