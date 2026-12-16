import { act, render, type Screen } from "../../test/render";
import { EnvironmentId, type ProjectScript } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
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
  type ProjectScriptActionResult,
  type ProjectScriptEditorRequest,
} from "./projectScriptEditor";

const onSubmit = vi.fn<Parameters<typeof ProjectScriptEditorDialog>[0]["onSubmit"]>();
const onClose = vi.fn();
const onDelete = vi.fn();

function request(name: string, error?: string): ProjectScriptEditorRequest {
  return {
    scriptId: name,
    initial: { ...EMPTY_PROJECT_SCRIPT_INPUT, name, command: `run-${name}` },
    ...(error === undefined ? {} : { error }),
  };
}

const open = (screen: Screen, nextRequest: ProjectScriptEditorRequest) =>
  screen.rerender(
    <StrictMode>
      <ProjectScriptEditorDialog
        environmentId={EnvironmentId.make("test")}
        request={nextRequest}
        scripts={
          nextRequest.scriptId === null
            ? []
            : [
                {
                  id: nextRequest.scriptId,
                  name: nextRequest.initial.name,
                  command: nextRequest.initial.command,
                  icon: nextRequest.initial.icon,
                  runOnWorktreeCreate: nextRequest.initial.runOnWorktreeCreate,
                },
              ]
        }
        onSubmit={onSubmit}
        onClose={onClose}
        onDelete={onDelete}
      />
    </StrictMode>,
  );

const submit = () => document.querySelector("form")!.requestSubmit();
const saveButton = () => document.querySelector<HTMLButtonElement>('button[type="submit"]')!;

function deferredSave() {
  let resolve!: (result: ProjectScriptActionResult) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<ProjectScriptActionResult>((resolveResult, rejectResult) => {
    resolve = resolveResult;
    reject = rejectResult;
  });
  return { promise, resolve, reject };
}

function setup() {
  onSubmit.mockReset();
  onClose.mockReset();
  onDelete.mockReset();
}

describe("project action editor save lifecycle", () => {
  it("does not close a replacement request or release its in-flight save", async () => {
    setup();
    await using screen = await render(null);
    const first = deferredSave();
    const second = deferredSave();
    onSubmit.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await open(screen, request("build"));
    await act(async () => submit());

    await open(screen, request("test"));
    expect(saveButton().disabled).toBe(false);
    expect(document.querySelector<HTMLInputElement>("#script-name")!.value).toBe("test");
    await act(async () => submit());

    await act(async () => first.resolve(AsyncResult.success(undefined)));
    expect(onClose).not.toHaveBeenCalled();
    expect(saveButton().disabled).toBe(true);

    await act(async () => second.resolve(AsyncResult.success(undefined)));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls.map(([scriptId]) => scriptId)).toEqual(["build", "test"]);
  });
});

describe("project action editor dismissal", () => {
  it("stays open when the user clicks outside the editor", async () => {
    setup();
    await using screen = await render(null);
    await open(screen, { scriptId: null, initial: EMPTY_PROJECT_SCRIPT_INPUT });
    await expect.element(page.getByRole("dialog")).toBeVisible();

    await userEvent.click(document.body, { position: { x: 1, y: 1 } });

    expect(onClose).not.toHaveBeenCalled();
  });
});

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
