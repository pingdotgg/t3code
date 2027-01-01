import { act, render, type Screen } from "../../test/render";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProjectScript } from "@t3tools/contracts/project";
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

const open = (
  screen: Screen,
  nextRequest: ProjectScriptEditorRequest,
  scripts: ProjectScript[] = [],
) =>
  screen.rerender(
    <StrictMode>
      <ProjectScriptEditorDialog
        environmentId={EnvironmentId.make("test")}
        request={nextRequest}
        scripts={scripts}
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

    const mod = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    await userEvent.keyboard(`{${mod}>}{Backspace}{/${mod}}`);
    await expect.element(field).toHaveValue("mod+backspace");
    await userEvent.keyboard("{Backspace}");
    await expect.element(field).toHaveValue("");

    await userEvent.keyboard("{Alt>}{Delete}{/Alt}");
    await expect.element(field).toHaveValue("alt+delete");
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
    await expect.element(field).toHaveValue("shift+esc");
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
      await expect.element(field).toHaveValue("shift+esc");
    }

    await userEvent.keyboard("{Escape}");
    await expect.element(field).toHaveValue("shift+esc");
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
    await open(
      screen,
      {
        scriptId: "test",
        initial: { ...EMPTY_PROJECT_SCRIPT_INPUT, name: "Test", command: "bun test" },
      },
      [
        {
          id: "test",
          name: "Test",
          command: "bun test",
          icon: "play",
          runOnWorktreeCreate: false,
        },
      ],
    );
    await expect.element(page.getByRole("dialog")).toBeVisible();
    const nameField = page.getByLabelText("Name");
    await expect.element(nameField).toHaveValue("Test");
    await nameField.fill("Lint");
    (page.getByRole("button", { name: "Delete", exact: true }).element() as HTMLElement).click();

    await expect.element(page.getByText('Delete action "Test"?')).toBeVisible();
  });
});

describe("project action editor removed elsewhere", () => {
  it("does not delete or save over an action re-added elsewhere with the same name", async () => {
    setup();
    await using screen = await render(null);
    const request: ProjectScriptEditorRequest = {
      scriptId: "build",
      initial: { ...EMPTY_PROJECT_SCRIPT_INPUT, name: "Build", command: "bun run build" },
    };
    const build = (command: string): ProjectScript => ({
      id: "build",
      name: "Build",
      command,
      icon: "build",
      runOnWorktreeCreate: false,
    });
    await open(screen, request, [build("bun run build")]);
    await expect.element(page.getByRole("dialog")).toBeVisible();
    const deleteButton = page.getByRole("button", { name: "Delete", exact: true });
    (deleteButton.element() as HTMLElement).click();
    await expect.element(page.getByRole("alertdialog")).toBeVisible();
    // Another window deletes the action, then adds a new one with the same name.
    await open(screen, request, []);
    await open(screen, request, [build("bun run build:prod")]);
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
    await expect.element(deleteButton).not.toBeInTheDocument();
    (page.getByRole("button", { name: "Save changes" }).element() as HTMLElement).click();

    await expect.element(page.getByRole("alert").getByText("Script not found.")).toBeVisible();
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
