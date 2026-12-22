import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Add a secret refuses a value over the limit instead of saving part of it",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({ project, title: "Long secret", messages: ["first"] });
    await t3.open(thread);

    const composer = screen.getByTestId("composer-editor");
    await composer.waitFor({ timeout: 60_000 });
    await composer.fill("/secret");
    await screen.getByRole("option", /secret/i).tap();
    const dialog = screen.getByRole("dialog", "Add a secret");
    await dialog.getByLabel("Value").fill("A".repeat(4_096) + "TAIL");
    await dialog.getByLabel("Name").fill("SERVICE_KEY");
    try {
      await expect(dialog.getByRole("alert")).toContainText("4096 characters");
      await expect(dialog.getByRole("button", "Add to message")).toBeDisabled();
    } finally {
      await app.screenshot("long-secret");
    }

    await dialog.getByLabel("Value").fill("A".repeat(4_096));
    await expect(dialog.getByRole("button", "Add to message")).toBeEnabled();
  },
);
