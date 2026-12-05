import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import type { ReactNode } from "react";

import { act, render } from "../../../test/render";
import {
  applyThemePalette,
  createVividThemeColors,
  getAppliedThemeSyntax,
  getCustomThemes,
  getStandardThemeColors,
  installCustomTheme,
  parseThemeFile,
  removeCustomTheme,
  THEME_FILE_VERSION,
  themeIdFromName,
  type ThemeDefinition,
} from "../../themePalette";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { ThemeEditorPanel } from "./ThemeEditorPanel";

function dragHeader(panel: HTMLElement, toX: number, toY: number) {
  const header = panel.querySelector<HTMLElement>("h2")!.closest<HTMLElement>(".cursor-grab")!;
  const rect = panel.getBoundingClientRect();
  const start = { clientX: rect.left + 40, clientY: rect.top + 10 };
  const init = { bubbles: true, button: 0, pointerId: 1 };
  header.dispatchEvent(new PointerEvent("pointerdown", { ...init, ...start }));
  header.dispatchEvent(
    new PointerEvent("pointermove", { ...init, clientX: toX + 40, clientY: toY + 10 }),
  );
  header.dispatchEvent(new PointerEvent("pointerup", init));
}

function dragResizeHandle(panel: HTMLElement, byX: number) {
  const handle = panel.querySelector<HTMLElement>(".cursor-se-resize")!;
  const rect = handle.getBoundingClientRect();
  const init = { bubbles: true, button: 0, pointerId: 2 };
  const start = { clientX: rect.left + 4, clientY: rect.top + 4 };
  handle.dispatchEvent(new PointerEvent("pointerdown", { ...init, ...start }));
  handle.dispatchEvent(
    new PointerEvent("pointermove", {
      ...init,
      clientX: start.clientX + byX,
      clientY: start.clientY,
    }),
  );
  handle.dispatchEvent(new PointerEvent("pointerup", init));
}

function pointerAt(target: HTMLElement, type: string, xFraction: number) {
  const rect = target.getBoundingClientRect();
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      button: 0,
      pointerId: 3,
      clientX: rect.left + rect.width * xFraction,
      clientY: rect.top + rect.height / 2,
    }),
  );
}

async function renderPanel(appContent?: ReactNode) {
  await page.viewport(1280, 900);
  await using stack = new AsyncDisposableStack();
  // Synthetic pointer ids are not active pointers, so the browser would reject capture.
  stack.use(vi.spyOn(HTMLElement.prototype, "setPointerCapture").mockImplementation(() => {}));
  // Tailwind is not loaded here; give the panel its fixed, card-sized box.
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = "[data-theme-editor-panel]{position:fixed;width:400px;height:300px}";
  stack.defer(() => style.remove());
  const screen = stack.use(
    await render(
      <>
        {appContent}
        <ThemeEditorPanel
          open
          onOpenChange={() => {}}
          onSaved={() => true}
          editingTheme={null}
          initialAppearance="dark"
          restoreTheme={() => {}}
        />
      </>,
    ),
  );
  const panel = screen.getByRole("dialog", { name: "Create theme" });
  await expect.element(panel).toBeVisible();
  const owned = stack.move();
  return {
    panel: panel.element() as HTMLElement,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

// The editor floats beside the Settings dialog, whose Esc handler sits on the document.
async function renderBesideSettings() {
  const onSettingsOpenChange = vi.fn();
  const onEditorOpenChange = vi.fn();
  await using stack = new AsyncDisposableStack();
  stack.use(
    await render(
      <>
        <Dialog onOpenChange={onSettingsOpenChange} open>
          <DialogPopup>
            <DialogTitle>Settings</DialogTitle>
          </DialogPopup>
        </Dialog>
        <ThemeEditorPanel
          open
          onOpenChange={onEditorOpenChange}
          onSaved={() => true}
          editingTheme={null}
          initialAppearance="light"
          restoreTheme={() => {}}
        />
      </>,
    ),
  );
  // Settings moves focus in on a later frame; landing after the test focuses the editor, it steals it.
  await expect.element(page.getByRole("button", { name: "Close" })).toHaveFocus();
  const screen = stack.move();
  return {
    onSettingsOpenChange,
    onEditorOpenChange,
    [Symbol.asyncDispose]: () => screen.disposeAsync(),
  };
}

const IME_ESCAPE_229 = { key: "Escape", keyCode: 229, bubbles: true, cancelable: true };

async function pressImeEscapes(target: HTMLElement) {
  // The bare 229 goes first, before a compositionend opens Base UI's own composition window.
  for (const { compositionEnd, ...composition } of [
    { key: "Escape", isComposing: false, keyCode: 229, compositionEnd: false },
    { key: "Escape", isComposing: true, keyCode: 27, compositionEnd: false },
    // Safari ends the composition just before the Escape keydown.
    { key: "Escape", isComposing: false, keyCode: 229, compositionEnd: true },
  ]) {
    const keydown = new KeyboardEvent("keydown", {
      ...composition,
      bubbles: true,
      cancelable: true,
    });
    await act(() => {
      if (compositionEnd)
        target.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      target.dispatchEvent(keydown);
    });
    expect(keydown.defaultPrevented).toBe(false);
  }
}

// The modal Settings dialog marks the editor inert, hiding it from role queries and pointer input.
async function editorElement(selector: string) {
  const query = () => document.querySelector<HTMLElement>(`[data-theme-editor-panel] ${selector}`);
  await expect.poll(query).toBeTruthy();
  return query()!;
}

describe("ThemeEditorPanel", () => {

  it("keeps appearance switching available in advanced mode for dual-palette themes", async () => {
    const editingTheme: ThemeDefinition = {
      id: "custom-hand-tuned",
      label: "Hand Tuned",
      appearance: "dark",
      colors: { ...getStandardThemeColors("dark"), sidebar: "#123456" },
      variants: {
        light: { ...getStandardThemeColors("light"), sidebar: "#abcdef" },
      },
    };
    await using _screen = await render(
      <ThemeEditorPanel
        open
        onOpenChange={() => {}}
        onSaved={() => true}
        editingTheme={editingTheme}
        initialAppearance="dark"
        restoreTheme={() => {}}
      />,
    );

    await expect
      .element(page.getByRole("switch", { name: "Use advanced theme colors" }))
      .toBeChecked();
    await userEvent.click(page.getByRole("button", { name: "Light" }));
    await expect
      .element(page.getByRole("textbox", { name: "Sidebar background hex value" }))
      .toHaveValue("#abcdef");
  });
});
