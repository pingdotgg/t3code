import { act, render, type Screen } from "../../test/render";
import { EnvironmentId, type ProjectScript } from "@t3tools/contracts";
import { StrictMode, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { isMacPlatform } from "~/lib/utils";

const scope = vi.hoisted(() => ({ canEdit: true }));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => scope.canEdit,
  useEnvironmentScope: () => scope.canEdit,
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
  scope.canEdit = true;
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

    await expect.element(page.getByText("Script not found.")).toBeVisible();
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

function OpenerHarness() {
  const [request, setRequest] = useState<ProjectScriptEditorRequest | null>(null);
  return (
    <>
      <button
        type="button"
        onClick={() => setRequest({ scriptId: null, initial: EMPTY_PROJECT_SCRIPT_INPUT })}
      >
        Add action
      </button>
      <ProjectScriptEditorDialog
        environmentId={EnvironmentId.make("test")}
        request={request}
        scripts={[]}
        onSubmit={onSubmit}
        onClose={() => setRequest(null)}
        onDelete={onDelete}
      />
    </>
  );
}

describe("project action editor focus", () => {
  it("focuses the name field on open and returns focus to the opener on close", async () => {
    setup();
    await using _screen = await render(
      <StrictMode>
        <OpenerHarness />
      </StrictMode>,
    );
    const opener = page.getByRole("button", { name: "Add action" });
    await opener.click();
    await expect.element(page.getByLabelText("Name")).toHaveFocus();

    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    await expect.element(opener).toHaveFocus();
  });

  it("moves focus into the editor when the name field is read-only", async () => {
    setup();
    scope.canEdit = false;
    await using _screen = await render(
      <StrictMode>
        <OpenerHarness />
      </StrictMode>,
    );
    await page.getByRole("button", { name: "Add action" }).click();
    await expect.element(page.getByRole("dialog").getByRole("switch").first()).toHaveFocus();
  });
});
