import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { type ReactNode } from "react";

import { act, render } from "../../../test/render";
import { ProviderAccentColorPicker } from "./ProviderAccentColorPicker";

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
