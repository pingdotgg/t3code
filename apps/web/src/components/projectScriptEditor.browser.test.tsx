import { act, render, type Screen } from "../../test/render";
import { EnvironmentId, type ProjectScript } from "@t3tools/contracts";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { isMacPlatform } from "~/lib/utils";

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));

import {
  EMPTY_PROJECT_SCRIPT_INPUT,
  ProjectScriptEditorDialog,
  type ProjectScriptEditorRequest,
} from "./projectScriptEditor";

const onSubmit = vi.fn<Parameters<typeof ProjectScriptEditorDialog>[0]["onSubmit"]>();
const onClose = vi.fn();
const onDelete = vi.fn();

const open = (screen: Screen, nextRequest: ProjectScriptEditorRequest) =>
  screen.rerender(
    <StrictMode>
      <ProjectScriptEditorDialog
        environmentId={EnvironmentId.make("test")}
        request={nextRequest}
        scripts={[]}
        onSubmit={onSubmit}
        onClose={onClose}
        onDelete={onDelete}
      />
    </StrictMode>,
  );

function setup() {
  onSubmit.mockReset();
  onClose.mockReset();
  onDelete.mockReset();
}

describe("project action editor keybinding capture", () => {
  it("captures modified shortcuts, clears on bare Backspace/Delete, ignores IME composition, and lets bare Escape close", async () => {
    setup();
    await using screen = await render(null);
    await open(screen, { scriptId: null, initial: EMPTY_PROJECT_SCRIPT_INPUT });
    await expect.element(page.getByRole("dialog")).toBeVisible();

    const field = page.getByLabelText("Keybinding");
    await expect.element(field).toHaveAttribute("data-keybinding-capture", "");
    await field.click();
    await expect.element(field).toHaveFocus();

    const isMac = isMacPlatform(navigator.platform);
    const mod = isMac ? "Meta" : "Control";
    await userEvent.keyboard(`{${mod}>}{Backspace}{/${mod}}`);
    await expect.element(field).toHaveValue(isMac ? "⌘Backspace" : "Ctrl+Backspace");
    await userEvent.keyboard("{Backspace}");
    await expect.element(field).toHaveValue("");

    await userEvent.keyboard("{Alt>}{Delete}{/Alt}");
    await expect.element(field).toHaveValue(isMac ? "⌥Delete" : "Alt+Delete");
    await userEvent.keyboard("{Delete}");
    await expect.element(field).toHaveValue("");

    const metaKey = mod === "Meta";
    for (const [key, code, expected] of [
      ["л", "KeyK", "mod+k"],
      ["#", "Backslash", "mod+#"],
    ] as const) {
      const keydown = new KeyboardEvent("keydown", {
        key,
        code,
        metaKey,
        ctrlKey: !metaKey,
        bubbles: true,
      });
      await act(() => {
        field.element().dispatchEvent(keydown);
      });
      await expect.element(field).toHaveValue(expected);
    }

    await userEvent.keyboard("{Shift>}{Escape}{/Shift}");
    await expect.element(field).toHaveValue(isMac ? "⇧Esc" : "Shift+Esc");
    expect(onClose).not.toHaveBeenCalled();

    for (const composition of [
      { key: "a", isComposing: true },
      { key: "a", isComposing: false, keyCode: 229 },
    ]) {
      const keydown = new KeyboardEvent("keydown", {
        ...composition,
        bubbles: true,
        cancelable: true,
      });
      await act(() => {
        field.element().dispatchEvent(keydown);
      });
      expect(keydown.defaultPrevented).toBe(false);
      await expect.element(field).toHaveValue(isMac ? "⇧Esc" : "Shift+Esc");
    }

    await userEvent.keyboard("{Escape}");
    await expect.element(field).toHaveValue(isMac ? "⇧Esc" : "Shift+Esc");
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("project action editor icon picker", () => {
  it("marks only the selected icon as pressed", async () => {
    setup();
    await using screen = await render(null);
    await open(screen, { scriptId: null, initial: EMPTY_PROJECT_SCRIPT_INPUT });
    const trigger = page.getByRole("button", { name: "Choose icon" });

    await trigger.click();
    await expect
      .element(page.getByRole("button", { name: "Play", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    await expect
      .element(page.getByRole("button", { name: "Build", exact: true }))
      .toHaveAttribute("aria-pressed", "false");
    await page.getByRole("button", { name: "Build", exact: true }).click();

    await trigger.click();
    await expect
      .element(page.getByRole("button", { name: "Build", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    await expect
      .element(page.getByRole("button", { name: "Play", exact: true }))
      .toHaveAttribute("aria-pressed", "false");
  });
});

describe("project action editor delete", () => {
  it("names the saved action in the delete confirmation after the name was edited", async () => {
    setup();
    await using screen = await render(null);
    await open(screen, {
      scriptId: "test",
      initial: { ...EMPTY_PROJECT_SCRIPT_INPUT, name: "Test", command: "bun test" },
    });
    await expect.element(page.getByRole("dialog")).toBeVisible();
    const nameField = page.getByLabelText("Name");
    await expect.element(nameField).toHaveValue("Test");
    await nameField.fill("Lint");
    (page.getByRole("button", { name: "Delete", exact: true }).element() as HTMLElement).click();

    await expect.element(page.getByText('Delete action "Test"?')).toBeVisible();
  });
});

describe("project action editor removed elsewhere", () => {
  it("does not save over an action re-added elsewhere with the same name", async () => {
    setup();
    await using screen = await render(null);
    const request: ProjectScriptEditorRequest = {
      scriptId: "build",
      initial: { ...EMPTY_PROJECT_SCRIPT_INPUT, name: "Build", command: "bun run build" },
    };
    const show = (scripts: ProjectScript[]) =>
      screen.rerender(
        <StrictMode>
          <ProjectScriptEditorDialog
            environmentId={EnvironmentId.make("test")}
            request={request}
            scripts={scripts}
            onSubmit={onSubmit}
            onClose={onClose}
            onDelete={onDelete}
          />
        </StrictMode>,
      );
    const build = (command: string): ProjectScript => ({
      id: "build",
      name: "Build",
      command,
      icon: "build",
      runOnWorktreeCreate: false,
    });
    await show([build("bun run build")]);
    await expect.element(page.getByRole("dialog")).toBeVisible();
    // Another window deletes the action, then adds a new one with the same name.
    await show([]);
    await show([build("bun run build:prod")]);
    (page.getByRole("button", { name: "Save changes" }).element() as HTMLElement).click();

    await expect.element(page.getByRole("alert").getByText("Script not found.")).toBeVisible();
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
