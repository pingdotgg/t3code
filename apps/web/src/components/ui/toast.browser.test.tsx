import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { AnchoredToastProvider, ToastProvider, toastManager } from "./toast";

describe("toastManager", () => {
  it("shows a toast added before any provider mounted", async () => {
    toastManager.add({ type: "info", title: "Raised before the first render" });

    await using _screen = await render(<ToastProvider>{null}</ToastProvider>);

    await expect.element(page.getByText("Raised before the first render")).toBeVisible();
  });

  it("clamps a long error description unless the toast asks for all of it", async () => {
    const clamped = "Clamped: the peer said no. ".repeat(8);
    const whole = "Whole: the peer said no. ".repeat(8);
    toastManager.add({ type: "error", title: "Clamped error", description: clamped });
    toastManager.add({
      type: "error",
      title: "Whole error",
      description: whole,
      data: { fullDescription: true },
    });

    await using _screen = await render(<ToastProvider>{null}</ToastProvider>);

    await expect.element(page.getByText(clamped.trim())).toHaveClass("line-clamp-4");
    await expect.element(page.getByText(whole.trim())).not.toHaveClass("line-clamp-4");
  });

  it("keeps the empty anchored toast viewport out of the accessibility tree", async () => {
    await using _screen = await render(<AnchoredToastProvider>{null}</AnchoredToastProvider>);

    const anchoredViewport = document.querySelector("[data-slot=toast-viewport-anchored]");
    expect(anchoredViewport).toHaveAttribute("aria-live", "polite");
    expect(anchoredViewport).not.toHaveAttribute("tabindex");
    expect(anchoredViewport).toHaveProperty("onclick", null);
    expect(document.querySelector("[data-slot=toast-portal-anchored]")).toHaveAttribute(
      "role",
      "none",
    );
  });

  it("leaves Cmd/Ctrl-click on a linked action and description to the browser and runs plain clicks in place", async () => {
    const onClick = vi.fn();
    toastManager.add({
      type: "success",
      title: "Thread completed",
      description: "Fix auth",
      actionProps: { children: "Open thread", onClick },
      data: { actionHref: "/local/thread-1" },
    });

    await using _screen = await render(<ToastProvider>{null}</ToastProvider>);

    const action = page.getByRole("link", { name: "Open thread" });
    const description = page.getByRole("link", { name: "Fix auth" });
    await expect.element(action).toHaveAttribute("href", "/local/thread-1");
    await expect.element(description).toHaveAttribute("href", "/local/thread-1");

    // Blocks the new tab without going through the spied instance method.
    const blockTab = (event: Event) => Event.prototype.preventDefault.call(event);
    for (const target of [action.element(), description.element()]) {
      using blocker = new DisposableStack();
      window.addEventListener("click", blockTab, { capture: true });
      blocker.defer(() => window.removeEventListener("click", blockTab, { capture: true }));
      for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
        const click = new MouseEvent("click", { bubbles: true, cancelable: true, ...modifier });
        const preventDefault = vi.spyOn(click, "preventDefault");
        target.dispatchEvent(click);
        expect(preventDefault).not.toHaveBeenCalled();
      }
    }
    expect(onClick).not.toHaveBeenCalled();

    for (const target of [action.element(), description.element()]) {
      const plainClick = new MouseEvent("click", { bubbles: true, cancelable: true });
      target.dispatchEvent(plainClick);
      expect(plainClick.defaultPrevented).toBe(true);
    }
    expect(onClick).toHaveBeenCalledTimes(2);
  });
});
