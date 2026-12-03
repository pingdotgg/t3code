import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Quoted single-word search excludes longer message words after an accent",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo");
    await t3.open("/");
    await screen.getByRole("button", "New thread in demo", { exact: true }).first().waitFor();
    for (const [title, message] of [
      ["Lunch notes", "Cafe\u0301teria"],
      ["Break notes", "Cafe today"],
    ] as const) {
      const thread = await t3.thread({ project, title, messages: ["Start"] });
      await t3.open(thread);
      await screen.getByText("first fixture turn complete").waitFor();
      const composer = screen.getByRole("textbox");
      await composer.fill(message);
      await composer.press("Enter");
      await screen.getByText("second fixture turn complete").waitFor();
    }

    await screen.getByRole("combobox", "Search threads").fill('"cafe"');
    const results = screen.getByRole("listbox", "Thread search results");
    await results.getByText("Break notes", { exact: true }).waitFor();
    await app.screenshot("quoted-single-word-message-results");
    await expect(results.getByText("Lunch notes", { exact: true })).toHaveCount(0);
  },
);
