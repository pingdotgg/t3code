import type { DesktopBridge, DesktopCliCommandState } from "@t3tools/contracts/ipc";
import { expect, it } from "vite-plus/test";

import "~/index.css";
import { render, stubGlobal } from "../../../test/render";
import { ToastProvider } from "../ui/toast";
import { CliCommandSettingsRow } from "./CliCommandSettingsRow";

const notOnPath: DesktopCliCommandState = {
  supported: true,
  installedPath: "/home/ada/.local/bin/t3",
  onPath: false,
  launcherPath: "/home/ada/.t3/bin/t3",
  pathSetup: { file: "~/.bashrc", added: false },
};

it("says why t3 was not added to PATH without Electron's internal text", async () => {
  const reason = "Could not add t3 to ~/.bashrc.";
  using _bridge = stubGlobal("desktopBridge", {
    cliCommand: {
      getState: async () => notOnPath,
      install: async () => notOnPath,
      uninstall: async () => notOnPath,
      // Electron's text for a rejected handler, as the renderer receives it.
      addToPath: async () => {
        throw new Error(
          `Error invoking remote method 'desktop:cli-command-add-to-path': DesktopCliCommandError: ${reason}`,
        );
      },
    },
  } satisfies Partial<DesktopBridge>);
  await using screen = await render(
    <ToastProvider>
      <CliCommandSettingsRow />
    </ToastProvider>,
  );

  await screen.getByRole("button", { name: "Add to PATH" }).click();

  await expect.element(screen.getByText("Could not add t3 to PATH")).toBeVisible();
  await expect.element(screen.getByText(reason, { exact: true })).toBeVisible();
});
