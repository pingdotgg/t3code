import { redirect, useLocation } from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { act, render } from "../../test/render";
import { useCommitOnBlur } from "../hooks/useCommitOnBlur";
import { AppRouteModal } from "./AppRouteModal";
import { commitNumberFieldOnEnter } from "./settings/commitNumberFieldOnEnter";
import { IntervalSecondsField } from "./settings/IntervalSecondsField";
import { NumberField, NumberFieldInput } from "./ui/number-field";

vi.mock("./chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));

function CommitOnBlurField({ onCommit }: { onCommit: (next: string) => void }) {
  return <input aria-label="Instructions" {...useCommitOnBlur("", onCommit)} />;
}

describe("AppRouteModal", () => {
  it("commits a focused field when Esc closes it", async () => {
    const onCommit = vi.fn();
    await using _screen = await render(
      <AppRouteModal label="Settings">
        <CommitOnBlurField onCommit={onCommit} />
      </AppRouteModal>,
      { router: "/settings/general" },
    );

    await page.getByRole("textbox", { name: "Instructions" }).fill("Keep titles short");
    await userEvent.keyboard("{Escape}");

    expect(onCommit).toHaveBeenCalledWith("Keep titles short");
  });

  // regression: #42075. Navigation: Back (mod+[) leaves the Settings route without closing the dialog.
  it("commits a focused field when the route goes back", async () => {
    const onCommit = vi.fn();
    function SettingsRoute() {
      const pathname = useLocation({ select: (location) => location.pathname });
      return pathname.startsWith("/settings") ? (
        <AppRouteModal label="Settings">
          <CommitOnBlurField onCommit={onCommit} />
        </AppRouteModal>
      ) : null;
    }
    await using screen = await render(<SettingsRoute />, { router: "/" });
    // The app redirects /settings, and the router skips onBeforeNavigate after a redirect.
    screen.router!.routeTree.update({
      beforeLoad: ({ location }: { location: { pathname: string } }) => {
        if (location.pathname === "/settings") throw redirect({ to: "/settings/general" });
      },
    });
    await screen.router!.navigate({ to: "/settings" });

    await page.getByRole("textbox", { name: "Instructions" }).fill("Keep titles short");
    screen.router!.history.back();

    await expect.element(page.getByRole("dialog", { name: "Settings" })).not.toBeInTheDocument();
    expect(onCommit).toHaveBeenCalledWith("Keep titles short");
  });

  // regression: #59813. The lg inset (40px) is shorter than the Linux and macOS titlebar (52px).
  it("clears a 52px native titlebar at lg width", async () => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1200, 900);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    Object.defineProperty(navigator, "windowControlsOverlay", {
      configurable: true,
      value: {
        visible: true,
        getTitlebarAreaRect: () => new DOMRect(0, 0, 1087, 52),
        addEventListener: () => {},
        removeEventListener: () => {},
      },
    });
    using _overlay = {
      [Symbol.dispose]: () => Reflect.deleteProperty(navigator, "windowControlsOverlay"),
    };
    await using _screen = await render(<AppRouteModal label="Settings">Settings</AppRouteModal>, {
      router: "/settings/general",
    });

    const dialog = page.getByRole("dialog", { name: "Settings" });
    await expect.element(dialog).toBeVisible();
    expect(dialog.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(52);
  });

  it("Esc cancels a number edit first, then closes without saving it", async () => {
    const onCommit = vi.fn();
    const onMixedCommit = vi.fn();
    await using _screen = await render(
      <AppRouteModal label="Settings">
        <IntervalSecondsField
          labels={{ decrease: "Decrease", input: "Interval", increase: "Increase" }}
          value={30}
          min={0}
          step={5}
          onCommit={onCommit}
        />
        <NumberField value={null} onValueCommitted={(next) => next !== null && onMixedCommit(next)}>
          <NumberFieldInput aria-label="Mixed" onKeyDown={commitNumberFieldOnEnter} />
        </NumberField>
      </AppRouteModal>,
      { router: "/settings/general" },
    );
    const dialog = page.getByRole("dialog", { name: "Settings" });
    const interval = page.getByRole("textbox", { name: "Interval" });
    const mixed = page.getByRole("textbox", { name: "Mixed" });

    for (const edit of ["45", "", "+"]) {
      await interval.fill(edit);
      await userEvent.keyboard("{Escape}");
      await expect.element(interval).toHaveValue("30");
      await expect.element(interval).toHaveFocus();
    }

    await interval.fill("45");
    const imeEscape = { key: "Escape", keyCode: 229, bubbles: true, cancelable: true };
    await act(() => interval.element().dispatchEvent(new KeyboardEvent("keydown", imeEscape)));
    await expect.element(interval).toHaveValue("45");
    expect(onCommit).not.toHaveBeenCalled();
    await userEvent.keyboard("{Enter}");
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(45, expect.anything());

    await mixed.fill("7");
    await userEvent.keyboard("{Escape}");
    await expect.element(mixed).toHaveValue("");
    await expect.element(dialog).toBeVisible();

    // The save of 45 has not come back yet; an untouched field must not swallow Escape.
    await interval.click();
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
    expect(onCommit).toHaveBeenCalledOnce();
    expect(onMixedCommit).not.toHaveBeenCalled();
  });
});
