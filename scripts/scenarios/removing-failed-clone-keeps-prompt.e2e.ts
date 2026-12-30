// oxlint-disable-next-line effecttsgo/node-builtin-import -- The fixture is a Git remote that has no repository.
import * as NodeHttp from "node:http";
import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

test(
  "Removing a project whose clone failed keeps the unsent prompt",
  WEB,
  async ({ dume, app, screen, browser }) => {
    const project = await dume.project("demo");
    const remote = NodeHttp.createServer((_request, response) => {
      response.writeHead(404).end();
    });
    try {
      await new Promise<void>((resolve) => remote.listen(0, "127.0.0.1", resolve));
      const address = remote.address();
      if (!address || typeof address === "string") throw new Error("No Git fixture port");

      await dume.open();
      const composer = screen.getByTestId("composer-editor");
      await composer.waitFor();
      const palette = screen.getByRole("dialog", "Command palette");
      await browser.keyboard.press("Control+k");
      await palette.getByRole("combobox").fill("> Add project");
      await palette.getByText("Add project", { exact: true }).tap();
      await palette.getByRole("option", /^Git URL/).tap();
      await palette.getByRole("combobox").fill(`http://127.0.0.1:${address.port}/missing.git`);
      await screen.getByRole("button", "Continue (Enter)").tap();
      await palette.getByRole("combobox").fill(`${project}-missing`);
      await palette.getByRole("button", /^(?:Create & )?Clone \(/).tap();
      await palette.waitFor({ state: "hidden" });

      // The clone toast, still closing, can show the same button.
      const removeProject = browser
        .locator("[data-composer-banner-stack]")
        .getByRole("button", "Remove project", { exact: true });
      await removeProject.waitFor();
      await composer.fill("Plan the next project");
      await app.screenshot("before-remove");
      await removeProject.tap();
      await removeProject.waitFor({ state: "detached" });

      try {
        await expect(composer).toContainText("Plan the next project");
      } finally {
        await app.screenshot("after-remove");
      }
    } finally {
      remote.close();
      remote.closeAllConnections();
    }
  },
);
