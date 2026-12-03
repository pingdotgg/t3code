/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "A chat command runs in an inline output card and survives reopening the thread",
  WEB,
  async ({ t3, app, screen, browser }) => {
    const project = await t3.project("inline-terminal");
    const thread = await t3.thread({
      project,
      title: "Inline terminal",
      model: "inline-command",
      messages: ["Show a shell command"],
    });
    await t3.open(thread);
    await screen.getByText("Run this command in your project:", { exact: true }).waitFor();
    const commandActionLabels = await browser.evaluate(() =>
      Array.from(document.querySelectorAll(".chat-markdown-codeblock button"))
        .map((button) => button.getAttribute("aria-label"))
        .filter((label): label is string => label !== null),
    );
    expect(commandActionLabels).toContain("Run command");
    await screen.getByRole("button", "Run command", { exact: true }).waitFor();
    const commandHeight = await browser.evaluate(
      () =>
        document.querySelector(".chat-markdown-shell-command")?.getBoundingClientRect().height ?? 0,
    );
    expect(commandHeight).toBeGreaterThan(0);
    expect(commandHeight).toBeLessThan(80);
    await app.screenshot("compact-command-before-running");
    await screen.getByRole("button", "Run command", { exact: true }).tap();
    const outputCard = screen.getByRole("region", "Command run", { exact: true });
    await expect(outputCard).toBeVisible();
    await expect(screen.getByLabel("Command output")).toHaveText("inline command ran");
    await expect(
      screen.getByRole("button", "Toggle terminal drawer", { exact: true }),
    ).toHaveAttribute("aria-pressed", "false");

    // Rerunning replaces the previous output instead of stacking another copy of it.
    const inlineHeight = () =>
      browser.evaluate(
        () =>
          document.querySelector('[data-command-run="inline"]')?.getBoundingClientRect().height ??
          0,
      );
    const heightBeforeRerun = await inlineHeight();
    const runButton = screen.getByRole("button", "Rerun command", { exact: true });
    await expect(runButton).toBeEnabled();
    await runButton.tap();
    await expect(screen.getByLabel("Command output")).toContainText("inline command ran");
    await app.screenshot("inline-command-rerun");
    expect(await inlineHeight()).toBeLessThanOrEqual(heightBeforeRerun + 12);

    await screen.getByRole("button", "Collapse output", { exact: true }).tap();
    await expect(screen.getByLabel("Command output")).toBeHidden();
    await screen.getByRole("button", "Expand output", { exact: true }).tap();
    await expect(screen.getByLabel("Command output")).toBeVisible();
    await app.screenshot("inline-command-running");
    await browser.emulateMedia({ colorScheme: "dark" });
    await app.screenshot("inline-command-dark");
    await browser.setViewport({ width: 768, height: 900 });
    await app.screenshot("inline-command-768");
    await browser.setViewport({ width: 375, height: 812 });
    await app.screenshot("inline-command-375");
    await browser.setViewport({ width: 1920, height: 1080 });
    await browser.emulateMedia({ colorScheme: "light" });
    await app.screenshot("inline-command-1920");
    await browser.evaluate(() => {
      document.documentElement.style.zoom = "2";
    });
    await app.screenshot("inline-command-200-percent");
    await browser.evaluate(() => {
      document.documentElement.style.zoom = "";
    });
    await browser.setViewport({ width: 1280, height: 800 });
    await browser.emulateMedia({ colorScheme: "light" });

    await t3.open(thread);
    await expect(screen.getByRole("region", "Command run", { exact: true })).toBeVisible();
    await expect(screen.getByLabel("Command output")).toContainText("inline command ran");
    await app.screenshot("inline-command-restored");
    await screen.getByRole("button", "Dismiss command", { exact: true }).tap();
    await expect(screen.getByRole("region", "Command run", { exact: true })).toBeHidden();
    await screen.getByRole("button", "Run command", { exact: true }).tap();
    await expect(screen.getByLabel("Command output")).toContainText("inline command ran");
    await expect(screen.getByRole("button", "Rerun command", { exact: true })).toBeEnabled();
    await screen.getByRole("button", "Open in terminal", { exact: true }).tap();
    await expect(screen.getByLabel("Terminal input")).toBeVisible();
  },
);
