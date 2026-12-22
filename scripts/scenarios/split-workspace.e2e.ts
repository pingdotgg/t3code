/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Split Workspace keeps conversations, layout and running turns independent",
  WEB,
  async ({ app, browser, screen, t3 }) => {
    const project = await t3.project("Split project");
    const otherProject = await t3.project("Other split project");
    const first = await t3.thread({
      project,
      title: "First panel",
      messages: ["First history"],
      model: "showcase",
    });
    const second = await t3.thread({
      project: otherProject,
      title: "Second panel",
      messages: ["Second history"],
      model: "showcase",
    });
    const third = await t3.thread({ project, title: "Third panel", messages: ["Third history"] });
    const replacement = await t3.thread({
      project: otherProject,
      title: "Replacement panel",
      messages: ["Replacement history"],
    });
    await browser.setViewport({ width: 1440, height: 950 });
    await t3.open(first);
    const panels = browser.locator("[data-split-pane]:not([hidden])");
    await expect(panels).toHaveCount(0);
    await screen.getByRole("textbox", "Message First panel", { exact: true }).waitFor();
    await app.screenshot("split-disabled");

    await t3.open("/settings/labs");
    await screen.getByRole("button", "I understand", { exact: true }).click();
    await screen.getByRole("switch", "Split Workspace", { exact: true }).click();
    await t3.open(first);
    await expect(panels).toHaveCount(1);

    const openToSide = async (threadId: string) => {
      const selector = `[data-sidebar-row$=":${threadId}"]`;
      await browser.locator(selector).waitFor();
      await browser.evaluate((row) => {
        const element = document.querySelector(row)!;
        const box = element.getBoundingClientRect();
        element.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            button: 2,
            clientX: box.left + box.width / 2,
            clientY: box.top + box.height / 2,
          }),
        );
        return null;
      }, selector);
      await screen.getByRole("menuitem", "Open to the side", { exact: true }).click();
    };

    await openToSide(second.threadId);
    await expect(panels).toHaveCount(2);
    const firstEditor = screen.getByRole("textbox", "Message First panel", { exact: true });
    const secondEditor = screen.getByRole("textbox", "Message Second panel", { exact: true });
    await firstEditor.pressSequentially("First independent prompt");
    await secondEditor.pressSequentially("Second independent prompt");
    await expect(firstEditor).toContainText("First independent prompt");
    await expect(secondEditor).toContainText("Second independent prompt");

    const activePanel = browser.locator("[data-split-active]");
    const panelShortcutModifier = await browser.evaluate(() =>
      navigator.platform.startsWith("Mac") ? "Meta+Alt" : "Control+Alt",
    );
    await secondEditor.press(`${panelShortcutModifier}+ArrowLeft`);
    await expect(
      activePanel.getByRole("textbox", "Message First panel", { exact: true }),
    ).toBeVisible();
    await expect(firstEditor).toBeFocused();
    await firstEditor.press(`${panelShortcutModifier}+ArrowRight`);
    await expect(secondEditor).toBeFocused();
    await expect(
      activePanel.getByRole("textbox", "Message Second panel", { exact: true }),
    ).toBeVisible();
    await expect(firstEditor).toContainText("First independent prompt");
    await expect(secondEditor).toContainText("Second independent prompt");

    const separator = screen.getByRole("separator", "Resize workspace columns", { exact: true });
    const divider = await browser.evaluate(() => {
      const area = document
        .querySelector('[role="separator"][aria-valuenow]')!
        .getBoundingClientRect();
      return { x: area.left + area.width / 2, y: area.top + area.height * 0.35 };
    });
    await browser.mouse.move(divider.x, divider.y);
    await browser.mouse.down();
    await browser.mouse.move(divider.x + 88, divider.y);
    await browser.mouse.up();
    await expect(separator).toHaveAttribute("aria-valuenow", "57");
    await separator.press("Home");
    await expect(separator).toHaveAttribute("aria-valuenow", "25");
    await screen.getByRole("button", "Arrange panels in rows", { exact: true }).last().click();
    await screen.getByRole("separator", "Resize workspace rows", { exact: true }).waitFor();
    await screen.getByRole("button", "Move panel", { exact: true }).last().press("ArrowUp");
    await expect(
      panels.first().getByRole("textbox", "Message Second panel", { exact: true }),
    ).toBeVisible();

    await screen.getByRole("button", "Maximize panel", { exact: true }).first().click();
    await expect(panels).toHaveCount(1);
    await screen.getByRole("button", "Restore workspace", { exact: true }).click();
    await expect(panels).toHaveCount(2);
    const gripDrag = await browser.evaluate(() => {
      const grip = document
        .querySelector("[data-split-controls] [draggable=true]")!
        .getBoundingClientRect();
      const destination = document
        .querySelectorAll("[data-split-pane]")[1]!
        .getBoundingClientRect();
      return {
        start: { x: grip.left + grip.width / 2, y: grip.top + grip.height / 2 },
        end: {
          x: destination.left + destination.width / 2,
          y: destination.top + destination.height / 3,
        },
      };
    });
    await browser.mouse.move(gripDrag.start.x, gripDrag.start.y);
    await browser.mouse.down();
    await browser.mouse.move(gripDrag.start.x + 14, gripDrag.start.y);
    await browser.mouse.move(gripDrag.end.x, gripDrag.end.y);
    await browser.mouse.move(gripDrag.end.x + 12, gripDrag.end.y);
    await browser.mouse.up();
    await expect(
      panels.first().getByRole("textbox", "Message First panel", { exact: true }),
    ).toBeVisible();
    await screen.getByRole("button", "Move panel", { exact: true }).last().press("ArrowUp");

    const drop = await browser.evaluate((id) => {
      const row = document.querySelector(`[data-sidebar-row$=":${id}"]`)!.getBoundingClientRect();
      const pane = document.querySelector("[data-split-active]")!.getBoundingClientRect();
      return {
        start: { x: row.left + row.width / 2, y: row.top + row.height / 2 },
        end: { x: pane.left + pane.width / 2, y: pane.top + pane.height * 0.18 },
      };
    }, third.threadId);
    await browser.mouse.move(drop.start.x, drop.start.y);
    await browser.mouse.down();
    await browser.mouse.move(drop.start.x + 12, drop.start.y);
    await browser.mouse.move(drop.end.x, drop.end.y);
    const preview = browser.locator("[data-split-drop-preview]");
    await expect(preview).toBeVisible();
    await expect(panels).toHaveCount(2);
    const dockBounds = await preview.getAttribute("style");
    await app.screenshot("split-drop-preview");
    await browser.mouse.up();
    await expect(panels).toHaveCount(3);
    await expect(preview).toHaveCount(0);
    await expect(browser.locator("[data-split-active]")).toHaveAttribute("style", dockBounds!);

    const chooseLayout = async (label: string) => {
      await screen.getByRole("button", "Choose panel layout", { exact: true }).first().click();
      await screen.getByRole("menuitem", label, { exact: true }).click();
    };
    const geometry = () =>
      browser.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>("[data-split-pane]")].map(({ style }) => [
          style.left,
          style.top,
          style.width,
          style.height,
        ]),
      );
    await screen.getByRole("button", "Maximize panel", { exact: true }).first().click();
    await expect(panels).toHaveCount(1);
    await chooseLayout("Side by side");
    await expect(panels).toHaveCount(3);
    expect((await geometry()).map(([, top, , height]) => [top, height])).toEqual([
      ["0%", "100%"],
      ["0%", "100%"],
      ["0%", "100%"],
    ]);
    await app.screenshot("split-three-columns");

    await chooseLayout("One beside two");
    const mixed = [
      ["0%", "0%", "50%", "100%"],
      ["50%", "0%", "50%", "50%"],
      ["50%", "50%", "50%", "50%"],
    ];
    expect(await geometry()).toEqual(mixed);
    await app.screenshot("split-one-beside-two");
    await browser.reload();
    await expect(panels).toHaveCount(3);
    expect(await geometry()).toEqual(mixed);
    await expect(panels).toHaveCount(3);
    const afterReload = await browser.evaluate(() =>
      Array.from(document.querySelectorAll("[data-split-pane] h2")).map(
        (heading) => heading.textContent,
      ),
    );
    expect(afterReload.indexOf("Second panel")).toBeLessThan(afterReload.indexOf("First panel"));
    await expect(firstEditor).toContainText("First independent prompt");
    await expect(secondEditor).toContainText("Second independent prompt");

    await firstEditor.press("Enter");
    await secondEditor.press("Enter");
    await expect(screen.getByText("Working for", { exact: false })).toHaveCount(2);
    await app.screenshot("split-concurrent-turns");
    await expect(screen.getByText("First independent prompt", { exact: true })).toBeVisible();
    await expect(screen.getByText("Second independent prompt", { exact: true })).toBeVisible();

    await panels.last().getByRole("button", "New thread in a split panel", { exact: true }).click();
    await expect(panels).toHaveCount(4);
    const draft = browser.locator("[data-split-pane][data-split-active]");
    await draft.getByRole("textbox").waitFor();
    await browser.keyboard.type("A separate draft");
    await expect(draft.getByRole("textbox")).toContainText("A separate draft");
    await app.screenshot("split-four-panels");
    const replace = await browser.evaluate((id) => {
      const row = document.querySelector(`[data-sidebar-row$=":${id}"]`)!.getBoundingClientRect();
      const pane = [...document.querySelectorAll("[data-split-pane]")].find(
        (element) => element.querySelector("h2")?.textContent === "Third panel",
      )!;
      const box = pane.getBoundingClientRect();
      return {
        id: pane.getAttribute("data-split-pane")!,
        start: { x: row.left + row.width / 2, y: row.top + row.height / 2 },
        end: { x: box.left + box.width / 2, y: box.top + box.height / 2 },
      };
    }, replacement.threadId);
    const replacedPane = browser.locator(`[data-split-pane="${replace.id}"]`);
    const beforeReplace = await geometry();
    await browser.mouse.move(replace.start.x, replace.start.y);
    await browser.mouse.down();
    await browser.mouse.move(replace.start.x + 12, replace.start.y);
    await browser.mouse.move(replace.end.x, replace.end.y);
    await expect(preview).toContainText("Replace thread");
    await app.screenshot("split-replace-preview");
    await browser.mouse.up();
    await expect(panels).toHaveCount(4);
    await expect(replacedPane.getByRole("textbox", "Message Replacement panel")).toBeVisible();
    expect(await geometry()).toEqual(beforeReplace);
    await firstEditor.click();
    await expect(
      browser
        .locator("[data-split-active]")
        .getByRole("textbox", "Message First panel", { exact: true }),
    ).toBeVisible();
    const draftPanel = panels.last();
    await browser.evaluate(() => {
      Object.defineProperty(navigator, "platform", { configurable: true, value: "MacIntel" });
      return null;
    });
    await draftPanel.getByRole("textbox").click();
    await browser.keyboard.press("Meta+w");
    const closeDialog = screen.getByRole("alertdialog", "Close this thread?", { exact: true });
    await closeDialog.getByRole("button", "Close thread", { exact: true }).click();
    await expect(panels).toHaveCount(3);
    await expect(browser.locator(`[data-sidebar-row$=":${third.threadId}"]`)).toBeVisible();
    await t3.open("/");
    await expect(panels).toHaveCount(3);

    const newThreadButton = screen.getByRole("button", "New thread", { exact: true });
    await expect(newThreadButton).toHaveAttribute("draggable", "true");
    const newThreadDrag = await browser.evaluate(() => {
      const button = document
        .querySelector('button[aria-label="New thread"]')!
        .getBoundingClientRect();
      const pane = document.querySelector("[data-split-active]")!.getBoundingClientRect();
      return {
        start: { x: button.left + button.width / 2, y: button.top + button.height / 2 },
        end: { x: pane.left + pane.width / 2, y: pane.top + pane.height * 0.8 },
      };
    });
    await browser.mouse.move(newThreadDrag.start.x, newThreadDrag.start.y);
    await browser.mouse.down();
    await browser.mouse.move(newThreadDrag.start.x + 10, newThreadDrag.start.y);
    await browser.mouse.move(newThreadDrag.end.x, newThreadDrag.end.y);
    await browser.mouse.move(newThreadDrag.end.x + 8, newThreadDrag.end.y);
    await expect(preview).toBeVisible();
    await expect(panels).toHaveCount(3);
    await app.screenshot("split-new-thread-drag-preview");
    await browser.mouse.up();
    await expect(panels).toHaveCount(4);
    await expect(firstEditor).toBeVisible();
    await expect(secondEditor).toBeVisible();
    await expect(draft.getByRole("textbox")).toBeFocused();
    const closeActivePanel = () =>
      draft.getByRole("button", "Close panel", { exact: true }).click();
    await closeActivePanel();
    await expect(panels).toHaveCount(3);

    const newThreadShortcut = await browser.evaluate(() =>
      navigator.platform.startsWith("Mac") ? "Meta+Shift+n" : "Control+Shift+n",
    );
    const placementDialog = screen.getByRole("dialog", "Where should the new thread open?");
    await firstEditor.press(newThreadShortcut);
    await expect(placementDialog).toBeVisible();
    await app.screenshot("split-new-thread-placement");
    await placementDialog.getByRole("checkbox", "Don't ask again", { exact: true }).click();
    await placementDialog.getByRole("button", "Open new panel", { exact: true }).click();
    await expect(panels).toHaveCount(4);
    await expect(firstEditor).toBeVisible();
    await expect(draft.getByRole("textbox")).toBeFocused();
    const rememberedDraftId = await draft.getAttribute("data-split-pane");
    await firstEditor.click();
    await draft.getByRole("textbox", "Message First panel", { exact: true }).waitFor();
    await firstEditor.press(newThreadShortcut);
    await expect(placementDialog).toBeVisible();
    await expect(
      placementDialog.getByRole("button", "Open new panel", { exact: true }),
    ).toBeDisabled();
    await placementDialog.getByRole("button", "Cancel", { exact: true }).click();
    await expect(panels).toHaveCount(4);
    await expect(placementDialog).toHaveCount(0);
    await browser
      .locator(`[data-split-pane="${rememberedDraftId}"]`)
      .getByRole("button", "Close panel", { exact: true })
      .click();
    await expect(panels).toHaveCount(3);
    await firstEditor.press(newThreadShortcut);
    await expect(panels).toHaveCount(4);
    await expect(placementDialog).toHaveCount(0);
    await closeActivePanel();

    await t3.open("/settings/labs");
    const reset = screen.getByRole("button", "Ask again when creating a thread", { exact: true });
    await reset.click();
    await expect(reset).toHaveCount(0);
    await t3.open(first);
    await firstEditor.press(newThreadShortcut);
    await expect(placementDialog).toBeVisible();
    await placementDialog.getByRole("button", "Use active panel", { exact: true }).click();
    await expect(panels).toHaveCount(3);
    await browser.waitForURL(/\/draft\//);
    const draftPaneId = await draft.getAttribute("data-split-pane");
    const draftComposer = browser
      .locator(`[data-split-pane="${draftPaneId}"]`)
      .getByRole("textbox", "Message New thread", { exact: true });
    await expect(draftComposer).toBeFocused();

    await browser.keyboard.down("Shift");
    await newThreadButton.click();
    await browser.keyboard.up("Shift");
    await expect(placementDialog).toBeVisible();
    await placementDialog.getByRole("button", "Use active panel", { exact: true }).click();
    await expect(placementDialog).toHaveCount(0);
    await expect(draftComposer).toBeFocused();
    await browser.keyboard.type("Ready to chat");
    await expect(draftComposer).toContainText("Ready to chat");
  },
);
