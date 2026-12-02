import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { AnchoredToastProvider, ToastProvider, toastManager } from "./toast";

describe("toastManager", () => {
  it("shows a toast added before any provider mounted", async () => {
    toastManager.add({ type: "info", title: "Raised before the first render" });

    await using _screen = await render(<ToastProvider>{null}</ToastProvider>);

    await expect.element(page.getByText("Raised before the first render")).toBeVisible();
  });

  it("exposes one Notifications landmark when both toast providers mount", async () => {
    await using _screen = await render(
      <ToastProvider>
        <AnchoredToastProvider>{null}</AnchoredToastProvider>
      </ToastProvider>,
    );

    const notifications = page.getByRole("region", { name: "Notifications" });
    await expect.element(notifications.first()).toBeInTheDocument();
    expect(
      notifications.elements(),
      "only the corner toast viewport should be a Notifications landmark",
    ).toHaveLength(1);
    await expect.element(notifications).toHaveAttribute("data-slot", "toast-viewport");

    const anchoredViewport = document.querySelector("[data-slot=toast-viewport-anchored]");
    expect(anchoredViewport).toHaveAttribute("aria-live", "polite");
  });

  it("consumes Escape when dismissing a focused toast", async () => {
    await using _screen = await render(<ToastProvider>{null}</ToastProvider>);
    const toastId = toastManager.add({ type: "info", title: "Escape toast", timeout: 0 });
    const escapeEvents: KeyboardEvent[] = [];
    let bubbledToWindow = 0;
    const onCaptureKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") escapeEvents.push(event);
    };
    const onBubbleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") bubbledToWindow += 1;
    };
    window.addEventListener("keydown", onCaptureKeyDown, true);
    window.addEventListener("keydown", onBubbleKeyDown);
    using _cleanup = {
      [Symbol.dispose]() {
        window.removeEventListener("keydown", onCaptureKeyDown, true);
        window.removeEventListener("keydown", onBubbleKeyDown);
        toastManager.close(toastId);
      },
    };

    const toast = page.getByRole("dialog", { name: "Escape toast" });
    await toast.click();
    await expect.element(toast).toHaveFocus();

    await userEvent.keyboard("{Escape}");

    await expect.element(toast).not.toBeInTheDocument();
    await vi.waitFor(() => {
      expect(escapeEvents).toHaveLength(1);
      expect(escapeEvents[0]?.defaultPrevented).toBe(true);
      expect(bubbledToWindow).toBe(0);
    });
  });

  it("lets a long error toast expand in place to its full text", async () => {
    await using _screen = await render(<ToastProvider>{null}</ToastProvider>);
    const longError = `The peer refused to register this environment: ${"Linked environments is off on that machine. ".repeat(4)}End of error.`;
    const toastId = toastManager.add({
      type: "error",
      title: "Could not link the environment",
      description: longError,
      timeout: 0,
    });
    using _cleanup = {
      [Symbol.dispose]() {
        toastManager.close(toastId);
      },
    };

    const toast = page.getByRole("dialog", { name: "Could not link the environment" });
    const description = toast.getByText(longError);
    const isClipped = () => {
      const element = description.element();
      return element.scrollHeight > element.clientHeight + 1;
    };
    await expect.element(description).toBeVisible();
    expect(isClipped(), "long error descriptions start clamped").toBe(true);

    await toast.getByRole("button", { name: "Show more" }).click();
    await expect
      .element(toast.getByRole("button", { name: "Show less" }))
      .toHaveAttribute("aria-expanded", "true");
    await vi.waitFor(() => expect(isClipped(), "expanded shows the whole error").toBe(false));
    await expect.element(toast.getByRole("button", { name: "Copy error" })).toBeVisible();

    await toast.getByRole("button", { name: "Show less" }).click();
    await expect
      .element(toast.getByRole("button", { name: "Show more" }))
      .toHaveAttribute("aria-expanded", "false");
    await vi.waitFor(() => expect(isClipped()).toBe(true));
  });

  it("shows no expand toggle on a short error toast", async () => {
    await using _screen = await render(<ToastProvider>{null}</ToastProvider>);
    const toastId = toastManager.add({
      type: "error",
      title: "Short failure",
      description: "Nothing to expand.",
      timeout: 0,
    });
    using _cleanup = {
      [Symbol.dispose]() {
        toastManager.close(toastId);
      },
    };

    const toast = page.getByRole("dialog", { name: "Short failure" });
    await expect.element(toast.getByText("Nothing to expand.")).toBeVisible();
    await expect.element(toast.getByRole("button", { name: "Copy error" })).toBeVisible();
    expect(toast.getByRole("button", { name: "Show more" }).elements()).toHaveLength(0);
  });
});
