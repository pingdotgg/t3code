import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { type ReactNode } from "react";

import { act, render } from "../../../test/render";
import { ProviderAccentColorPicker } from "./ProviderAccentColorPicker";
import { ThemeColorField } from "./ThemeColorPicker";

const HUE = "Accent color hue";

async function renderPicker(ui: ReactNode) {
  await using stack = new AsyncDisposableStack();
  // Synthetic pointer ids are not active pointers, so the browser would reject capture.
  stack.use(vi.spyOn(HTMLElement.prototype, "setPointerCapture").mockImplementation(() => {}));
  const screen = stack.use(await render(ui));
  const environment = stack.move();
  return Object.assign(screen, {
    [Symbol.asyncDispose]: () => environment.disposeAsync(),
  });
}

function byLabel<T extends HTMLElement = HTMLElement>(label: string) {
  const element = document.querySelector<T>(`[aria-label="${label}"]`);
  if (!element) throw new Error(`No element labelled ${label}`);
  return element;
}

const slider = (label: string) => byLabel<HTMLInputElement>(label);

async function open(triggerLabel: string) {
  await userEvent.click(byLabel(triggerLabel));
  await vi.waitFor(() => byLabel(HUE));
}

async function press(label: string, key: string, shift = false) {
  const target = slider(label);
  await act(async () => target.focus());
  await userEvent.keyboard(shift ? `{Shift>}{${key}}{/Shift}` : `{${key}}`);
}

describe("provider accent color picker", () => {
  it("keeps live color editing and allows clearing back to unset", async () => {
    const onCommit = vi.fn();
    await using screen = await renderPicker(
      <ProviderAccentColorPicker
        displayName="Example provider"
        value="#ff0000"
        onCommit={onCommit}
      />,
    );

    await open("Change accent color for Example provider");
    await press(HUE, "ArrowRight", true);
    expect(onCommit).toHaveBeenLastCalledWith("#ff2a00");
    await userEvent.click(page.getByRole("button", { name: "Clear color", exact: true }));
    expect(onCommit).toHaveBeenLastCalledWith("");
    await expect
      .element(screen.getByRole("button", { name: "Add accent color for Example provider" }))
      .toBeVisible();
  });
});

describe("theme color picker", () => {
  it("accepts trimmed bare hex live and commits 3-digit shorthand only on blur or Enter", async () => {
    const onChange = vi.fn();
    await using _screen = await renderPicker(
      <ThemeColorField role="accent" value="#ff0000" onChange={onChange} />,
    );

    await open("Choose Accent color color");
    const hex = page.getByRole("textbox", { name: "Accent color picker hex value" });
    const rgb = page.getByRole("textbox", { name: "Accent color picker RGB value" });

    // Trimmed bare 6-digit hex commits live.
    await userEvent.fill(hex, "  3B82F6  ");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith("accent", "#3b82f6");

    // Backspacing through 4- and 3-digit prefixes must not commit shorthand mid-deletion.
    await userEvent.fill(hex, "#3b82f6");
    onChange.mockClear();
    for (const expected of ["#3b82f", "#3b82", "#3b8"]) {
      await userEvent.keyboard("{Backspace}");
      await expect.element(hex).toHaveValue(expected);
      expect(onChange).not.toHaveBeenCalled();
    }

    // Shorthand with # commits on blur, not while typing.
    await userEvent.fill(hex, "#09f");
    expect(onChange).not.toHaveBeenCalled();
    await userEvent.click(rgb);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith("accent", "#0099ff");
    await expect.element(hex).toHaveValue("#0099ff");

    // Bare trimmed shorthand commits on Enter without double-committing on subsequent blur.
    onChange.mockClear();
    await userEvent.fill(hex, "  0f9  ");
    expect(onChange).not.toHaveBeenCalled();
    await userEvent.keyboard("{Enter}");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith("accent", "#00ff99");
    await expect.element(hex).toHaveValue("#00ff99");
    await userEvent.click(rgb);
    expect(onChange).toHaveBeenCalledTimes(1);

    // Escape cancels a pending shorthand draft without committing it.
    onChange.mockClear();
    await userEvent.fill(hex, "#abc");
    await userEvent.keyboard("{Escape}");
    expect(onChange).not.toHaveBeenCalled();

    // Clicking outside the popover commits a pending shorthand draft on blur.
    await open("Choose Accent color color");
    const reopenedHex = page.getByRole("textbox", { name: "Accent color picker hex value" });
    await userEvent.fill(reopenedHex, "09f");
    expect(onChange).not.toHaveBeenCalled();
    await userEvent.click(document.body);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith("accent", "#0099ff");
  });
});
