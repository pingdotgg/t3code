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
  it.each(["light", "dark"] as const)(
    "previews and saves matching light syntax when copying a %s-only theme",
    async (seedAppearance) => {
      const copyName = "Draft preview copy";
      const active = installCustomTheme(
        parseThemeFile({
          version: THEME_FILE_VERSION,
          name: "Active preview theme",
          appearance: "light",
          colors: { canvas: "#ffffff" },
          syntax: { light: { keyword: { color: "#aa2266" } } },
        }),
      );
      using _active = {
        [Symbol.dispose]() {
          removeCustomTheme(themeIdFromName(copyName));
          removeCustomTheme(active.id);
          applyThemePalette("light");
        },
      };
      const syntax = { keyword: { color: "#4422cc" } };
      const draft = parseThemeFile({
        version: THEME_FILE_VERSION,
        name: "Draft preview theme",
        appearance: seedAppearance,
        colors: { canvas: seedAppearance === "light" ? "#fafafa" : "#101010" },
        syntax: { light: syntax },
      });
      const restoreTheme = () => applyThemePalette(active.id);
      restoreTheme();

      {
        await using screen = await render(
          <ThemeEditorPanel
            open
            onOpenChange={() => {}}
            onSaved={() => true}
            editingTheme={null}
            seedTheme={draft}
            seedName={copyName}
            initialAppearance="light"
            restoreTheme={restoreTheme}
          />,
        );
        if (seedAppearance === "dark") {
          await userEvent.click(screen.getByRole("button", { name: "Light", exact: true }));
        }
        const expectedSyntax = seedAppearance === "light" ? syntax : undefined;
        expect(getAppliedThemeSyntax("light")).toEqual(expectedSyntax);

        await userEvent.click(screen.getByRole("button", { name: "Create theme", exact: true }));
        const copy = getCustomThemes().find((theme) => theme.label === copyName);
        expect(copy?.appearance).toBe("light");
        expect(copy?.syntax?.light).toEqual(expectedSyntax);
      }

      expect(getAppliedThemeSyntax("light")).toEqual(active.syntax?.light);
    },
  );

  it("keeps syntax colors for the existing appearance when merging themes", async () => {
    const target = installCustomTheme(
      parseThemeFile({
        version: THEME_FILE_VERSION,
        name: "Merge target",
        appearance: "light",
        colors: { canvas: "#ffffff" },
        syntax: { light: { keyword: { color: "#111111" } } },
      }),
    );
    using _target = { [Symbol.dispose]: () => removeCustomTheme(target.id) };
    const source = installCustomTheme(
      parseThemeFile({
        version: THEME_FILE_VERSION,
        name: "Merge source",
        appearance: "dark",
        colors: { canvas: "#101010" },
        syntax: {
          dark: { keyword: { color: "#eeeeee" } },
          light: { keyword: { color: "#ff0000" } },
        },
      }),
    );
    using _source = { [Symbol.dispose]: () => removeCustomTheme(source.id) };
    // Layer 6 renders the editor as a floating panel in a portal, outside the render container.
    await using _screen = await render(
      <ThemeEditorPanel
        open
        onOpenChange={() => {}}
        onSaved={() => true}
        editingTheme={source}
        initialAppearance="dark"
        restoreTheme={() => applyThemePalette("light")}
      />,
    );

    // Layer 6 opens a custom theme in advanced colors, which hide the name field.
    await act(() =>
      (
        page.getByRole("switch", { name: "Use advanced theme colors" }).element() as HTMLElement
      ).click(),
    );
    await userEvent.fill(page.getByRole("textbox", { name: "Theme name" }), target.label);
    await userEvent.click(page.getByRole("button", { name: /Merge into/ }));

    expect(getCustomThemes().find((theme) => theme.id === target.id)?.syntax).toEqual({
      light: { keyword: { color: "#111111" } },
      dark: { keyword: { color: "#eeeeee" } },
    });
  });

  it("keeps its left edge when resized after the window shrank", async () => {
    await using view = await renderPanel();
    dragHeader(view.panel, 700, 40);
    await expect.poll(() => view.panel.style.left).toBe("700px");

    await page.viewport(600, 900);
    await expect.poll(() => Number.parseFloat(view.panel.style.left)).toBeLessThan(600);
    const clampedLeft = view.panel.style.left;

    dragResizeHandle(view.panel, -100);
    await expect.poll(() => view.panel.style.width).not.toBe("");
    expect(view.panel.style.left).toBe(clampedLeft);
  });

  it("returns to where the user left it when the window shrinks and grows back", async () => {
    await page.viewport(1280, 900);
    // Synthetic pointer ids are not active pointers, so the browser would reject capture.
    using _capture = vi
      .spyOn(HTMLElement.prototype, "setPointerCapture")
      .mockImplementation(() => {});
    // Tailwind is not loaded here; give the panel its fixed, card-sized box.
    const style = document.head.appendChild(document.createElement("style"));
    style.textContent = "[data-theme-editor-panel]{position:fixed;width:400px;height:300px}";
    using _style = { [Symbol.dispose]: () => style.remove() };
    await using screen = await render(
      <ThemeEditorPanel
        open
        onOpenChange={() => {}}
        onSaved={() => true}
        editingTheme={null}
        initialAppearance="dark"
        restoreTheme={() => {}}
      />,
    );
    const panel = screen.getByRole("dialog", { name: "Create theme" });
    await expect.element(panel).toBeVisible();

    dragHeader(panel.element() as HTMLElement, 700, 40);
    await expect.poll(() => (panel.element() as HTMLElement).style.left).toBe("700px");

    await page.viewport(600, 900);
    await expect
      .poll(() => Number.parseFloat((panel.element() as HTMLElement).style.left))
      .toBeLessThan(600);

    await page.viewport(1280, 900);
    await expect.poll(() => (panel.element() as HTMLElement).style.left).toBe("700px");
  });

  it("restores the colors from before the picker opened when Escape closes it", async () => {
    await using _view = await renderPanel();
    const hex = page.getByRole("textbox", { name: "Accent hex value" });
    const original = (hex.element() as HTMLInputElement).value;
    await userEvent.click(page.getByRole("button", { name: "Choose Accent color" }));
    const hue = page.getByRole("slider", { name: "Accent hue" });
    await expect.element(hue).toBeInTheDocument();
    const hueSlider = hue.element() as HTMLElement;

    await act(async () => {
      pointerAt(hueSlider, "pointerdown", 0.5);
      pointerAt(hueSlider, "pointerup", 0.5);
    });
    await expect.element(hex).not.toHaveValue(original);
    const edited = (hex.element() as HTMLInputElement).value;

    const pickerHex = page.getByRole("textbox", { name: "Accent picker hex value" });
    await act(() =>
      pickerHex.element().dispatchEvent(new KeyboardEvent("keydown", IME_ESCAPE_229)),
    );
    await expect.element(hue).toBeInTheDocument();
    expect((hex.element() as HTMLInputElement).value).toBe(edited);

    await act(async () => {
      pointerAt(hueSlider, "pointerdown", 0.25);
      hueSlider.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }));
      // The drag keeps going while the picker animates out.
      pointerAt(hueSlider, "pointermove", 0.75);
      pointerAt(hueSlider, "pointerup", 0.75);
    });
    expect((hex.element() as HTMLInputElement).value).toBe(original);
  });

  it("keeps the typed text while backspacing the background hex past valid shorthand", async () => {
    await using _view = await renderPanel();
    const hex = page.getByRole("textbox", { name: "Background hex value" });
    await userEvent.fill(hex, "#222222");
    await expect.element(hex).toHaveValue("#222222");

    // Four- and three-digit prefixes are valid shorthand; the guided palette must not rewrite them.
    for (const expected of ["#22222", "#2222", "#222", "#22", "#2", "#", ""]) {
      await userEvent.keyboard("{Backspace}");
      await expect.element(hex).toHaveValue(expected);
    }

    await userEvent.keyboard("#3366cc");
    await expect.element(hex).toHaveValue("#3366cc");
    await act(async () => (hex.element() as HTMLInputElement).blur());
    await expect.element(hex).toHaveValue("#3366cc");
  });

  it("rejects invalid simple colors on submit and preserves them while editing the sibling color", async () => {
    const themeName = "Invalid simple color test";
    using _cleanup = {
      [Symbol.dispose]() {
        removeCustomTheme(themeIdFromName(themeName));
        applyThemePalette("light");
      },
    };
    const onOpenChange = vi.fn();
    const onSaved = vi.fn(() => true);
    await using screen = await render(
      <ThemeEditorPanel
        open
        onOpenChange={onOpenChange}
        onSaved={onSaved}
        editingTheme={null}
        initialAppearance="dark"
        restoreTheme={() => {}}
      />,
    );

    const background = screen.getByRole("textbox", { name: "Background hex value" });
    const accent = screen.getByRole("textbox", { name: "Accent hex value" });
    await userEvent.fill(screen.getByRole("textbox", { name: "Theme name" }), themeName);
    await userEvent.fill(background, "#112233");
    await userEvent.keyboard("{Backspace}");
    await expect.element(background).toHaveValue("#11223");

    // The redesign holds Create back while a color is invalid and names the color instead.
    await expect
      .element(screen.getByRole("button", { name: "Create theme", exact: true }))
      .toBeDisabled();
    expect(onSaved).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(getCustomThemes().find((theme) => theme.label === themeName)).toBeUndefined();
    await expect.element(screen.getByText(/isn’t a valid color/)).toBeVisible();

    await userEvent.fill(accent, "#3366cc");
    await expect.element(background).toHaveValue("#11223");
    await expect.element(accent).toHaveValue("#3366cc");

    await userEvent.fill(background, "#112233");
    await userEvent.click(screen.getByRole("button", { name: "Create theme", exact: true }));
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    const saved = getCustomThemes().find((theme) => theme.label === themeName);
    expect(saved?.managed).toBe(true);
    expect(saved?.colors).toEqual(createVividThemeColors("dark", "#112233", "#3366cc"));
  });

  it("commits a typed shorthand hex when inspecting an advanced color switches modes", async () => {
    await using _view = await renderPanel(<div className="bg-sidebar" data-testid="app-sidebar" />);
    await userEvent.click(page.getByRole("button", { name: "Inspect app colors" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Background hex value" }), "#abc");

    // Inspect mode cancels the pointerdown, so the hex field keeps focus while it unmounts.
    const sidebar = page.getByTestId("app-sidebar").element() as HTMLElement;
    await act(async () => pointerAt(sidebar, "pointerdown", 0.5));

    await expect
      .element(page.getByRole("switch", { name: "Use advanced theme colors" }))
      .toBeChecked();
    await expect
      .element(page.getByRole("textbox", { name: "Background hex value" }))
      .toHaveValue("#aabbcc");
  });

  it("closes on Escape without closing Settings", async () => {
    await using view = await renderBesideSettings();
    const input = await editorElement("input");
    input.focus();
    await pressImeEscapes(input);
    expect(view.onEditorOpenChange).not.toHaveBeenCalled();
    expect(view.onSettingsOpenChange).not.toHaveBeenCalled();

    await userEvent.keyboard("{Escape}");

    expect(view.onEditorOpenChange).toHaveBeenCalledWith(false);
    expect(view.onSettingsOpenChange).not.toHaveBeenCalled();
  });

  it("leaves inspection on Escape without closing the editor or Settings", async () => {
    await using view = await renderBesideSettings();
    (await editorElement('[aria-label="Inspect app colors"]')).click();
    await editorElement('[aria-label="Cancel inspecting app colors"]');
    await pressImeEscapes(await editorElement("input"));
    await editorElement('[aria-label="Cancel inspecting app colors"]');
    expect(view.onEditorOpenChange).not.toHaveBeenCalled();
    expect(view.onSettingsOpenChange).not.toHaveBeenCalled();

    await userEvent.keyboard("{Escape}");

    await editorElement('[aria-label="Inspect app colors"]');
    expect(view.onEditorOpenChange).not.toHaveBeenCalled();
    expect(view.onSettingsOpenChange).not.toHaveBeenCalled();
  });

  it("closes on a second Escape from the Custom CSS editor without closing Settings", async () => {
    await using view = await renderBesideSettings();
    await editorElement("button[aria-expanded]");
    const cssToggle = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        "[data-theme-editor-panel] button[aria-expanded]",
      ),
    ).find((button) => button.textContent?.includes("Custom CSS"));
    expect(cssToggle).toBeDefined();
    cssToggle!.click();

    const editor = await editorElement('textarea[aria-label="Custom CSS"]');
    editor.focus();
    const imeEscape = new KeyboardEvent("keydown", IME_ESCAPE_229);
    await act(() => editor.dispatchEvent(imeEscape));
    expect(imeEscape.defaultPrevented).toBe(false);
    await userEvent.keyboard("{Escape}");
    editor.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "Escape",
        repeat: true,
      }),
    );

    expect(view.onEditorOpenChange).not.toHaveBeenCalled();
    expect(view.onSettingsOpenChange).not.toHaveBeenCalled();

    await userEvent.keyboard("{Escape}");

    expect(view.onEditorOpenChange).toHaveBeenCalledWith(false);
    expect(view.onSettingsOpenChange).not.toHaveBeenCalled();
  });

  it("finds a French color label with decomposed accents", async () => {
    await using screen = await render(
      <ThemeEditorPanel
        open
        onOpenChange={() => {}}
        onSaved={() => true}
        editingTheme={null}
        initialAppearance="dark"
        restoreTheme={() => {}}
      />,
      { locale: "fr" },
    );
    const panel = screen.getByRole("dialog", { name: "Créer un thème" });
    await act(() => (panel.getByRole("switch").element() as HTMLElement).click());

    const filter = panel.getByRole("searchbox", { name: "Filtrer les couleurs" });
    const raisedSurface = panel.getByText("Surface surélevée", { exact: true });
    await filter.fill("Surface surélevée");
    await expect.element(raisedSurface).toBeVisible();

    await filter.fill("Surface sure\u0301leve\u0301e");
    expect(raisedSurface.query()).not.toBeNull();
  });

  it("clears the advanced color filter on Escape before closing on a second Escape", async () => {
    await using view = await renderBesideSettings();
    (await editorElement('[aria-label="Use advanced theme colors"]')).click();

    const filter = (await editorElement('input[aria-label="Filter colors"]')) as HTMLInputElement;
    filter.focus();
    await userEvent.keyboard("accent");
    await expect.poll(() => filter.value).toBe("accent");

    await userEvent.keyboard("{Escape}");
    await expect.poll(() => filter.value).toBe("");
    expect(view.onEditorOpenChange).not.toHaveBeenCalled();
    expect(view.onSettingsOpenChange).not.toHaveBeenCalled();

    await act(async () => {
      filter.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "Escape",
          repeat: true,
        }),
      );
    });
    expect(view.onEditorOpenChange).not.toHaveBeenCalled();
    expect(view.onSettingsOpenChange).not.toHaveBeenCalled();

    await userEvent.keyboard("{Escape}");
    expect(view.onEditorOpenChange).toHaveBeenCalledWith(false);
    expect(view.onSettingsOpenChange).not.toHaveBeenCalled();
  });

  it("keeps the color filter on an IME Escape", async () => {
    await using view = await renderBesideSettings();
    (await editorElement('[aria-label="Use advanced theme colors"]')).click();

    const filter = (await editorElement('input[aria-label="Filter colors"]')) as HTMLInputElement;
    filter.focus();
    await userEvent.keyboard("accent");
    await expect.poll(() => filter.value).toBe("accent");

    await pressImeEscapes(filter);
    expect(filter.value).toBe("accent");
    expect(view.onEditorOpenChange).not.toHaveBeenCalled();
    expect(view.onSettingsOpenChange).not.toHaveBeenCalled();
  });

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
