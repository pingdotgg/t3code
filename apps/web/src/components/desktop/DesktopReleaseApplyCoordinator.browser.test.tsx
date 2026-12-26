import type { DesktopBridge } from "@t3tools/contracts/ipc";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { resetConfirmDialogForTests } from "../../confirmDialog";
import { act, render } from "../../../test/render";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { DesktopReleaseApplyCoordinator } from "./DesktopReleaseApplyCoordinator";

it("shows the Restart T3 Code confirmation modal and reports Cancel vs Confirm", async () => {
  const originalBridge = window.desktopBridge;
  using _restoreBridge = {
    [Symbol.dispose]: () => {
      resetConfirmDialogForTests();
      if (originalBridge === undefined) {
        Reflect.deleteProperty(window, "desktopBridge");
      } else {
        window.desktopBridge = originalBridge;
      }
    },
  };

  let emitPrompt: ((prompt: { readonly id: string; readonly commit: string }) => void) | null =
    null;
  const respondReleaseApplyPrompt = vi.fn(async () => {});
  window.desktopBridge = {
    ...originalBridge,
    onReleaseApplyPrompt: (
      listener: (prompt: { readonly id: string; readonly commit: string }) => void,
    ) => {
      emitPrompt = listener;
      return () => {
        emitPrompt = null;
      };
    },
    respondReleaseApplyPrompt,
  } as unknown as DesktopBridge;

  await using _screen = await render(
    <>
      <ConfirmDialogHost />
      <DesktopReleaseApplyCoordinator />
    </>,
    { router: false },
  );

  // Cancel path: default focus stays on Cancel so Escape or Enter does not accidentally restart.
  await act(() => {
    emitPrompt?.({ id: "req-cancel", commit: "a47ee4aa738ea575e68f8320609a96ffd7f68fec" });
  });
  const dialog = page.getByRole("alertdialog", { name: "Restart T3 Code?" });
  await expect.element(dialog).toBeVisible();
  await expect
    .element(dialog)
    .toHaveAccessibleDescription(
      "Running local tasks may be interrupted. Staged update a47ee4aa73 is ready to apply.",
    );
  const cancelButton = page.getByRole("button", { name: "Cancel" });
  await expect.element(cancelButton).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(respondReleaseApplyPrompt).toHaveBeenCalledWith("req-cancel", false),
  );
  await expect.element(dialog).not.toBeInTheDocument();

  // Confirm path: explicit click on Confirm approves the restart.
  await act(() => {
    emitPrompt?.({ id: "req-confirm", commit: "a47ee4aa738ea575e68f8320609a96ffd7f68fec" });
  });
  await expect.element(dialog).toBeVisible();
  await page.getByRole("button", { name: "Confirm" }).click();
  await vi.waitFor(() =>
    expect(respondReleaseApplyPrompt).toHaveBeenCalledWith("req-confirm", true),
  );
});
