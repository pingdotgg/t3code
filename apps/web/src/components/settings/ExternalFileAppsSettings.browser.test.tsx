import { RegistryContext } from "@effect/atom-react";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render, stubGlobal } from "../../../test/render";
import { ExternalFileAppsSettings } from "./ExternalFileAppsSettings";

it("offers to retry a failed read and then shows the saved associations", async () => {
  const getExternalFileApps = vi
    .fn()
    .mockRejectedValueOnce(new Error("Settings could not be read"))
    .mockResolvedValue({
      fileManager: "C:\\Apps\\Files.exe",
      byExtension: { ".pdf": "C:\\Apps\\Acrobat.exe" },
    });
  using _bridge = stubGlobal("desktopBridge", {
    getExternalFileApps,
    configureExternalFileApp: vi.fn(),
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [],
  });
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <ExternalFileAppsSettings />
    </RegistryContext.Provider>,
  );

  await expect.element(screen.getByText("Could not load external file app settings")).toBeVisible();
  await expect
    .element(screen.getByText("Use the system file manager to show file locations."))
    .not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Retry" }).click();
  await expect.element(screen.getByText("Acrobat", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Files", { exact: true })).toBeVisible();
  expect(getExternalFileApps).toHaveBeenCalledTimes(2);
});
