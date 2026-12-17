import type { DesktopUpdateState } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { showBootError } from "./bootError";

it.each([false, true])(
  "offers recovery from the freshest available updater state (push available: %s)",
  async (pushAvailable) => {
    const bootShell = document.createElement("div");
    bootShell.id = "boot-shell";
    document.body.append(bootShell);
    const state = (status: DesktopUpdateState["status"]) => ({ status }) as DesktopUpdateState;
    const downloadUpdate = vi.fn(async () => ({ state: state("downloaded") }));
    const installUpdate = vi.fn(async () => ({ state: state("idle") }));
    vi.stubGlobal("desktopBridge", {
      getClientPlatform: () => "darwin",
      getUpdateState: async () => state("available"),
      onUpdateState: (receive: (update: DesktopUpdateState) => void) => {
        if (!pushAvailable) throw new Error("Updater subscription unavailable");
        receive(state("downloaded"));
        return () => undefined;
      },
      cliCommand: { getState: async () => null },
      downloadUpdate,
      installUpdate,
    });
    try {
      showBootError(new Error("test startup failure"));
      if (pushAvailable) {
        await page.getByRole("button", { name: "Restart to update" }).click();
        expect(installUpdate).toHaveBeenCalledTimes(1);
      } else {
        await page.getByRole("button", { name: "Download update" }).click();
        expect(downloadUpdate).toHaveBeenCalledTimes(1);
      }
    } finally {
      bootShell.remove();
      vi.unstubAllGlobals();
    }
  },
);
