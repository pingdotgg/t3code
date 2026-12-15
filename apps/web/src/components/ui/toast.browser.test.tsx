import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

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
});
