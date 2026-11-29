/// <reference lib="dom" />
// The harness passes the app only named variables, so run with:
// T3_SCENARIO_INHERIT_ENV=T3CODE_HOME_ENABLED T3CODE_HOME_ENABLED=true vp run scenarios <this file>
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "A group made from Settings gets a sidebar row, takes chats, and goes away when removed",
  WEB,
  async ({ t3, app, browser, screen }) => {
    if (
      process.env.T3CODE_HOME_ENABLED !== "true" ||
      !process.env.T3_SCENARIO_INHERIT_ENV?.includes("T3CODE_HOME_ENABLED")
    ) {
      throw new Error(
        "Run with T3_SCENARIO_INHERIT_ENV=T3CODE_HOME_ENABLED T3CODE_HOME_ENABLED=true.",
      );
    }

    // An ordinary chat to put in the group later.
    const project = await t3.project("demo");
    const chat = await t3.thread({ project, title: "Ordinary chat", messages: ["first"] });

    // Turn Home on. The default model is the free Replay agent, so the picker needs no change.
    await t3.open("/settings/home");
    const settingsUrl = await browser.url();
    await screen.getByRole("button", "Turn on Home", { exact: true }).tap();
    await expect(browser).not.toHaveURL(settingsUrl);

    // 1. Create a group from Settings.
    await t3.open("/settings/home");
    await expect(screen.getByRole("button", "Open Home", { exact: true })).toBeVisible();
    await screen.getByLabel("Name").fill("Automations");
    await screen
      .getByLabel("What does it own?")
      .fill("Scheduled tasks and the chats that run them.");
    const beforeCreate = await browser.url();
    await screen.getByRole("button", "Create group", { exact: true }).tap();
    await expect(browser).not.toHaveURL(beforeCreate);

    await t3.open("/settings/home");
    await expect(screen.getByText("Automations", { exact: true }).first()).toBeVisible();
    await expect(screen.getByText("Remove group", { exact: true })).toBeVisible();
    await app.screenshot("settings-home-and-automations");
    await browser.keyboard.press("Escape");
    await expect(screen.getByText("New group", { exact: true })).toBeHidden();

    // 2. The sidebar has a row for the group below Home, and it opens the group's thread.
    const homeRow = screen.getByTestId("sidebar-home-row").first();
    const groupRow = screen.getByRole("button", "Automations", { exact: true });
    await expect(homeRow).toBeVisible();
    await expect(groupRow).toBeVisible();
    const rowTops = await browser.evaluate(() => {
      const top = (label: string) =>
        document
          .querySelector(`[data-testid="sidebar-home-row"][aria-label^="${label}"]`)
          ?.getBoundingClientRect().top ?? -1;
      return { home: top("Home"), group: top("Automations") };
    });
    expect(rowTops.home).toBeGreaterThanOrEqual(0);
    expect(rowTops.group).toBeGreaterThan(rowTops.home);

    const beforeOpen = await browser.url();
    await groupRow.tap();
    await expect(browser).not.toHaveURL(beforeOpen);
    await expect(browser).toHaveURL(/home/);
    await expect(groupRow).toHaveAttribute("aria-current", "page");
    await app.screenshot("automations-thread-open");

    // 3. An ordinary chat's menu offers Add to group, then Remove from the group.
    await t3.open(chat);
    const openMenu = () =>
      screen.getByRole("button", "Ordinary chat", { exact: false }).first().secondaryTap();
    await openMenu();
    const addToGroup = screen.getByRole("menuitem", "Add to group", { exact: true });
    await addToGroup.waitFor();
    await addToGroup.hover();
    const addToAutomations = screen.getByRole("menuitem", "Automations", { exact: true });
    await addToAutomations.waitFor();
    await app.screenshot("chat-menu-add-to-group");
    await addToAutomations.tap();

    await openMenu();
    const removeFromGroup = screen.getByRole("menuitem", "Remove from Automations", {
      exact: true,
    });
    await removeFromGroup.waitFor();
    await expect(screen.getByRole("menuitem", "Add to group", { exact: true })).toBeHidden();
    await app.screenshot("chat-menu-remove-from-group");
    await browser.keyboard.press("Escape");

    // 4. Turn the group off and on again, then remove it.
    await t3.open("/settings/home");
    const turnOff = screen.getByRole("button", "Turn off", { exact: true });
    await expect(turnOff).toHaveCount(2);
    await turnOff.nth(1).tap();
    await expect(screen.getByRole("button", "Turn on", { exact: true })).toBeVisible();
    await app.screenshot("automations-off");
    await browser.keyboard.press("Escape");
    await expect(groupRow).toBeHidden();
    await expect(homeRow).toBeVisible();
    await app.screenshot("automations-off-sidebar");

    // Turning it on opens its thread, with the row back in the sidebar.
    await t3.open("/settings/home");
    const beforeTurnOn = await browser.url();
    await screen.getByRole("button", "Turn on", { exact: true }).tap();
    await expect(browser).not.toHaveURL(beforeTurnOn);
    await browser.keyboard.press("Escape");
    await expect(groupRow).toBeVisible();
    await app.screenshot("automations-on-again");
    await t3.open("/settings/home");
    await expect(screen.getByText("Remove group", { exact: true })).toBeVisible();
    await screen.getByRole("button", "Remove", { exact: true }).first().tap();
    await expect(screen.getByText("Remove group", { exact: true })).toBeHidden();
    await app.screenshot("automations-removed");
    await browser.keyboard.press("Escape");
    await expect(groupRow).toBeHidden();
    await expect(homeRow).toBeVisible();
  },
);
