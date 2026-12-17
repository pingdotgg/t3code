import {
  EnvironmentId,
  PluginId,
  PluginPanelId,
  PluginRelativeHtmlPath,
  type PluginDescriptor,
  type PluginDiagnostic,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "~/index.css";
import { PluginsSettingsView } from "./PluginsSettingsPanel";

const ENV_ID = EnvironmentId.make("env-1");

const SAMPLE_PLUGINS: ReadonlyArray<PluginDescriptor> = [
  {
    id: PluginId.make("rscode"),
    name: "RSCode",
    version: "1.0.0",
    description: "Open workspaces and files in RSCode",
    enabled: true,
    permissions: ["notifications"],
    editors: [
      {
        pluginId: PluginId.make("rscode"),
        id: "rscode",
        label: "RSCode",
        commands: ["rscode"],
        launchStyle: "goto",
        remoteScheme: "rscode",
      },
    ],
    panels: [
      {
        pluginId: PluginId.make("rscode"),
        id: PluginPanelId.make("notes"),
        title: "Notes",
        location: "sidebar",
        entry: PluginRelativeHtmlPath.make("ui/index.html"),
      },
    ],
  },
];

const SAMPLE_DIAGNOSTICS: ReadonlyArray<PluginDiagnostic> = [
  {
    directoryName: "broken",
    severity: "error",
    phase: "manifest",
    message: "Invalid manifest JSON",
  },
];

it("renders plugins, diagnostics, and gates toggle by settings:write", async () => {
  const onTogglePlugin = vi.fn();
  const onOpenPluginsFolder = vi.fn();

  await using screen = await render(
    <PluginsSettingsView
      environmentId={ENV_ID}
      environmentLabel="Workstation"
      plugins={SAMPLE_PLUGINS}
      diagnostics={SAMPLE_DIAGNOSTICS}
      pluginsDirectoryPath="/home/dev/.t3/userdata/plugins"
      canWriteSettings
      canOpenFolder={false}
      pendingPluginIds={new Set()}
      onTogglePlugin={onTogglePlugin}
      onOpenPluginsFolder={onOpenPluginsFolder}
    />,
  );

  await expect.element(page.getByText("/home/dev/.t3/userdata/plugins")).toBeVisible();
  await expect.element(page.getByText("RSCode").first()).toBeVisible();
  await expect.element(page.getByText("Invalid manifest JSON")).toBeVisible();

  const toggle = page.getByRole("switch", { name: "Enable RSCode" });
  await expect.element(toggle).toBeEnabled();
  await toggle.click();

  expect(onTogglePlugin).toHaveBeenCalledWith(PluginId.make("rscode"), false);

  await screen.rerender(
    <PluginsSettingsView
      environmentId={ENV_ID}
      environmentLabel="Workstation"
      plugins={SAMPLE_PLUGINS}
      diagnostics={SAMPLE_DIAGNOSTICS}
      pluginsDirectoryPath="/home/dev/.t3/userdata/plugins"
      canWriteSettings={false}
      canOpenFolder={false}
      pendingPluginIds={new Set()}
      onTogglePlugin={onTogglePlugin}
      onOpenPluginsFolder={onOpenPluginsFolder}
    />,
  );
  await expect.element(page.getByRole("switch", { name: "Enable RSCode" })).toBeDisabled();
});
