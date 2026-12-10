import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Resetting a project's pull request templates keeps its custom writing instructions",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    await t3.open("/settings/source-control");

    const scope = (name: string) => screen.getByRole("button", `Project scope: ${name}`);
    const selectProject = async () => {
      await scope("All projects").tap();
      await screen.getByRole("menuitemradio").filter({ hasText: "demo" }).tap();
      await scope("demo").waitFor();
    };
    const mode = screen.getByRole("combobox", "Commit and pull request writing");
    const instructions = screen.getByRole("textbox", "Custom commit and pull request instructions");
    const templates = screen.getByRole("switch", "Follow pull request templates");
    const advanced = browser
      .locator("#source-control-text-generation")
      .getByRole("button", "Advanced", { exact: true });
    const customInstructions = "Keep commit subjects under 50 characters.";

    await selectProject();
    await mode.tap();
    await screen.getByRole("option", "Custom instructions", { exact: true }).tap();
    await instructions.fill(customInstructions);
    await instructions.press("Tab");
    await advanced.tap();
    await templates.tap();

    await scope("demo").tap();
    await screen.getByRole("menuitemradio", "All projects", { exact: true }).tap();
    await advanced.tap();
    await browser
      .locator("#follow-change-request-templates")
      .getByRole("button", /Show where this value comes from/)
      .tap();
    await screen.getByText("Off", { exact: true }).waitFor();
    await screen.getByRole("button", "Reset it", { exact: true }).tap();
    await screen.getByText("Off", { exact: true }).waitFor({ state: "hidden" });
    await browser.keyboard.press("Escape");

    await selectProject();
    await app.screenshot("writing-after-template-reset");
    await expect(mode).toHaveText("Custom instructions");
    await expect(instructions).toHaveValue(customInstructions);
  },
);
