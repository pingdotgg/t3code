import { redirect, useLocation } from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../test/render";
import { useCommitOnBlur } from "../hooks/useCommitOnBlur";
import { AppRouteModal } from "./AppRouteModal";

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

  it("renders as a centered fixed-max-width modal on wide viewports and closes on backdrop click", async () => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    await page.viewport(1600, 1000);

    await using screen = await render(
      <AppRouteModal label="Settings">
        <div>Settings body</div>
      </AppRouteModal>,
      { router: "/settings/general" },
    );

    const dialog = page.getByRole("dialog", { name: "Settings" });
    await expect.element(dialog).toBeVisible();
    const rect = dialog.element().getBoundingClientRect();
    expect(Math.round(rect.width)).toBe(1280);
    expect(rect.left).toBeGreaterThan(0);
    expect(Math.round(rect.left)).toBe(Math.round(window.innerWidth - rect.right));

    // Clicking the backdrop outside the centered modal dismisses it.
    const modalViewport = dialog.element().parentElement as HTMLElement;
    modalViewport.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    modalViewport.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    modalViewport.dispatchEvent(new MouseEvent("click", { bubbles: true }));

    await expect.element(dialog).not.toBeInTheDocument();
    expect(screen.router?.state.location.pathname).toBe("/");
  });

  it("lets onEscapeKey consume Escape before dismissing the modal", async () => {
    let shouldConsume = true;
    await using _screen = await render(
      <AppRouteModal
        label="Settings"
        onEscapeKey={() => {
          if (!shouldConsume) return false;
          shouldConsume = false;
          return true;
        }}
      >
        <div>Settings body</div>
      </AppRouteModal>,
      { router: "/settings/general" },
    );

    const dialog = page.getByRole("dialog", { name: "Settings" });
    await expect.element(dialog).toBeVisible();

    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).toBeVisible();

    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
  });
});
