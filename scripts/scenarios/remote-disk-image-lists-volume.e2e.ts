// @effect-diagnostics-next-line nodeBuiltinImport:off -- Read the existing binary disk-image fixture.
import * as NodeFSP from "node:fs/promises";
import { expect } from "e2e";

import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { makeState, test, WEB } from "./t3.ts";

test(
  "A disk image preview lists files from a connected environment",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const server = startSecondServer(app.baseUrl!);
    try {
      const { host, token } = await server.ready;
      const { state } = makeState(SECOND_HOME);
      const image = await NodeFSP.readFile(
        new URL("../../apps/web/test/fixtures/disk-images/demo.dmg", import.meta.url),
      );
      const project = await state.project("Remote release", { "demo.dmg": image });
      const thread = await state.thread({
        project,
        title: "Review release disk image",
        messages: ['See :codex-file-citation{path="demo.dmg"}'],
      });

      await t3.open("/settings/connections");
      await screen.getByRole("button", "Add environment").tap();
      const dialog = screen.getByRole("dialog", "Add Environment", { exact: true });
      await dialog.getByPlaceholder("backend.example.com").fill(host);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment").tap();
      await dialog.waitFor({ state: "hidden" });
      await screen
        .getByRole("dialog", "Settings", { exact: true })
        .getByRole("button", "Close", { exact: true })
        .tap();
      await browser.locator(`[data-sidebar-row$=":${thread.threadId}"]`).tap();
      await screen.getByRole("button", "Thread actions for Review release disk image").waitFor();
      await screen.getByRole("button", /^Agent See/).tap();
      await screen.getByRole("link", /^demo\.dmg/).tap();

      const preview = screen.getByRole("region", "Workspace panel: demo.dmg");
      const entry = preview.getByText("Demo.app", { exact: true });
      await entry.or(preview.getByRole("alert")).first().waitFor();
      await app.screenshot("remote-disk-image");
      expect(await entry.isVisible()).toBe(true);
    } finally {
      await server.stop();
    }
  },
);
