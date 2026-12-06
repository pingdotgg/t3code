import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@t3tools/contracts/settings";
import { useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
import { TYPOGRAPHY_ADVANCED_STORAGE_KEY } from "../../appearanceFonts";
import { removeLocalStorageItem } from "../../hooks/useLocalStorage";
import { TypographySection } from "./TypographySettings";

const state = vi.hoisted(() => ({
  searchTargetId: null as string | null,
  settings: null as UnifiedSettings | null,
  listeners: new Set<() => void>(),
}));

vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() =>
    useSyncExternalStore(
      (listener) => {
        state.listeners.add(listener);
        return () => state.listeners.delete(listener);
      },
      () => state.settings ?? DEFAULT_UNIFIED_SETTINGS,
    )) as never,
  useUpdateScopedSettings: (() => (patch: Partial<UnifiedSettings>) => {
    state.settings = { ...(state.settings ?? DEFAULT_UNIFIED_SETTINGS), ...patch };
    for (const listener of state.listeners) listener();
  }) as never,
}));
// The previews mount Ghostty and Shiki, which this test does not exercise.
vi.mock(import("./SettingsFontPreviews"), () => ({
  CodeFontPreview: () => <div />,
  PromptFontPreview: () => <div />,
  TerminalFontPreview: () => <div />,
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  useSettingsSearchTargetId: () => state.searchTargetId,
}));

function setup(searchTargetId: string | null) {
  state.searchTargetId = searchTargetId;
  state.settings = DEFAULT_UNIFIED_SETTINGS;
  state.listeners.clear();
  removeLocalStorageItem(TYPOGRAPHY_ADVANCED_STORAGE_KEY);
  return {
    [Symbol.dispose]: () => {
      state.settings = DEFAULT_UNIFIED_SETTINGS;
      state.listeners.clear();
      removeLocalStorageItem(TYPOGRAPHY_ADVANCED_STORAGE_KEY);
    },
  };
}

async function dispatchEscape(input: { element(): Element }) {
  const event = new KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: true,
  });
  let propagated = false;
  const onDocumentKeyDown = (received: KeyboardEvent) => {
    if (received === event) propagated = true;
  };
  document.addEventListener("keydown", onDocumentKeyDown);
  try {
    await act(() => input.element().dispatchEvent(event));
  } finally {
    document.removeEventListener("keydown", onDocumentKeyDown);
  }
  return { defaultPrevented: event.defaultPrevented, propagated };
}

describe("TypographySection", () => {
  it("trims whitespace from font family input before saving", async () => {
    using _storage = setup(null);
    await using screen = await render(<TypographySection />);
    using _timers = fakeTimers();
    const input = screen.getByRole("textbox", { name: "Interface font family" });
    const resetButton = screen.getByRole("button", { name: "Reset interface font to default" });

    const initialSettings = state.settings;
    await input.fill("   ");
    await userEvent.keyboard("{Enter}");
    await expect.element(input).toHaveValue("");
    await expect.element(resetButton).not.toBeInTheDocument();
    expect(state.settings).toBe(initialSettings);

    await input.fill("  monospace  ");
    await userEvent.keyboard("{Enter}");
    await expect.element(input).toHaveValue("monospace");
    expect(state.settings?.fontFamilySans).toBe("monospace");

    // A debounced save of the trimmed value must not strip the space the user is typing.
    const savedSettings = state.settings;
    await userEvent.keyboard(" ");
    await act(() => vi.advanceTimersByTime(400));
    expect(state.settings).toBe(savedSettings);
    await expect.element(input).toHaveValue("monospace ");
    expect(await dispatchEscape(input)).toEqual({ defaultPrevented: false, propagated: true });
    await userEvent.tab();
    await expect.element(input).toHaveValue("monospace");

    await input.fill("  NoSuchFont  ");
    await userEvent.tab();
    await expect.element(input).toHaveValue("  NoSuchFont  ");
    await expect.element(input).toHaveAttribute("aria-invalid", "true");
    expect(state.settings).toBe(savedSettings);
  });

  it("updates reply line and paragraph spacing, previews the computed styles, and resets", async () => {
    using _storage = setup(null);
    await using screen = await render(<TypographySection />);

    const lineTrigger = screen.getByRole("combobox", { name: "Line spacing" });
    const paragraphTrigger = screen.getByRole("combobox", { name: "Paragraph spacing" });
    const resetLine = screen.getByRole("button", { name: "Reset line spacing to default" });
    const resetParagraph = screen.getByRole("button", {
      name: "Reset paragraph spacing to default",
    });

    await expect.element(resetLine).not.toBeInTheDocument();
    await expect.element(resetParagraph).not.toBeInTheDocument();

    const preview = screen.container.querySelector(".chat-reply-spacing-preview");
    const paragraphs = preview?.querySelectorAll("p") ?? [];
    expect(paragraphs).toHaveLength(2);
    const firstParagraph = paragraphs[0]!;
    const secondParagraph = paragraphs[1]!;

    const defaultLineHeight = Number.parseFloat(getComputedStyle(secondParagraph).lineHeight);
    const defaultParagraphMargin = Number.parseFloat(getComputedStyle(secondParagraph).marginTop);
    expect(Number.parseFloat(getComputedStyle(firstParagraph).marginTop)).toBe(0);

    await userEvent.click(lineTrigger);
    await userEvent.click(screen.getByRole("option", { name: "Spacious" }));
    expect(state.settings?.chatLineSpacing).toBe("spacious");
    await expect.element(resetLine).toBeInTheDocument();
    const spaciousLineHeight = Number.parseFloat(getComputedStyle(secondParagraph).lineHeight);
    expect(spaciousLineHeight).toBeGreaterThan(defaultLineHeight);

    await userEvent.click(paragraphTrigger);
    await userEvent.click(screen.getByRole("option", { name: "Spacious" }));
    expect(state.settings?.chatParagraphSpacing).toBe("spacious");
    await expect.element(resetParagraph).toBeInTheDocument();
    const spaciousParagraphMargin = Number.parseFloat(getComputedStyle(secondParagraph).marginTop);
    expect(spaciousParagraphMargin).toBeGreaterThan(defaultParagraphMargin);
    expect(Number.parseFloat(getComputedStyle(firstParagraph).marginTop)).toBe(0);

    await userEvent.click(resetLine);
    expect(state.settings?.chatLineSpacing).toBe("default");
    await expect.element(resetLine).not.toBeInTheDocument();
    expect(Number.parseFloat(getComputedStyle(secondParagraph).lineHeight)).toBe(defaultLineHeight);

    await userEvent.click(resetParagraph);
    expect(state.settings?.chatParagraphSpacing).toBe("default");
    await expect.element(resetParagraph).not.toBeInTheDocument();
    expect(Number.parseFloat(getComputedStyle(secondParagraph).marginTop)).toBe(
      defaultParagraphMargin,
    );

    // A default-scoped preview must not inherit spacious reply spacing from :root.
    document.documentElement.dataset.chatLineSpacing = "spacious";
    document.documentElement.dataset.chatParagraphSpacing = "spacious";
    try {
      expect(Number.parseFloat(getComputedStyle(secondParagraph).lineHeight)).toBe(
        defaultLineHeight,
      );
      expect(Number.parseFloat(getComputedStyle(secondParagraph).marginTop)).toBe(
        defaultParagraphMargin,
      );
    } finally {
      delete document.documentElement.dataset.chatLineSpacing;
      delete document.documentElement.dataset.chatParagraphSpacing;
    }
  });
});
