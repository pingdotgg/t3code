import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

test(
  "A clone suggests the repository folder when an SSH parent contains a question mark",
  WEB,
  async ({ dume, app, screen, browser }) => {
    await dume.project("demo");
    await dume.open();
    await screen.getByTestId("composer-editor").waitFor();
    const palette = screen.getByRole("dialog", "Command palette");
    await browser.keyboard.press("Control+k");
    await palette.getByRole("combobox").fill("> Add project");
    await palette.getByText("Add project", { exact: true }).tap();
    await palette.getByRole("option", /^Git URL/).tap();
    await palette.getByRole("combobox").fill("git@host.example:team?region=us/repo.git");
    await screen.getByRole("button", "Continue (Enter)").tap();
    await screen.getByRole("button", /^(?:Create & )?Clone \(/).waitFor();
    const destination = palette.getByRole("combobox");
    await app.screenshot("ssh-clone-destination");
    expect(await destination.inputValue()).toMatch(/\/repo\/?$/);
  },
);
