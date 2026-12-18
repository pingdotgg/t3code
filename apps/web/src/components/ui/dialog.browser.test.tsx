import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { requestConfirmDialog, resetConfirmDialogForTests } from "~/confirmDialog";
import { act, render } from "../../../test/render";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogPopup,
  AlertDialogTitle,
} from "./alert-dialog";
import { Dialog, DialogPopup, DialogTitle, DialogTrigger } from "./dialog";

describe("dialog initial focus", () => {
  it.each([
    {
      label: "destructive opt-in",
      options: { variant: "destructive", initialFocus: "confirm" },
      focused: "Cancel",
      confirmed: false,
    },
    { label: "opt-in", options: { initialFocus: "confirm" }, focused: "Confirm", confirmed: true },
  ] as const)(
    "focuses $focused for a $label confirmation",
    async ({ options, focused, confirmed }) => {
      resetConfirmDialogForTests();
      await using _screen = await render(<ConfirmDialogHost />);
      let confirmation: Promise<boolean> | undefined;
      await act(() => {
        confirmation = requestConfirmDialog("Continue?", options);
      });

      await expect.element(page.getByRole("button", { name: focused, exact: true })).toHaveFocus();
      await userEvent.keyboard("{Enter}");
      await expect(confirmation).resolves.toBe(confirmed);
    },
  );
});

describe("dialog lazy popup mounting", () => {
  it("defers controlled DialogPopup mounting until first open and restores focus on close", async () => {
    const onBodyRender = vi.fn();

    function Body() {
      onBodyRender();
      return <p>Dialog body</p>;
    }

    function Harness() {
      const [open, setOpen] = useState(false);
      const [tick, setTick] = useState(0);
      return (
        <div>
          <button type="button" onClick={() => setTick((n) => n + 1)}>
            Rerender {tick}
          </button>
          <button type="button" onClick={() => setOpen(true)}>
            Open dialog
          </button>
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogPopup>
              <DialogTitle>Lazy dialog</DialogTitle>
              <Body />
            </DialogPopup>
          </Dialog>
        </div>
      );
    }

    await using _screen = await render(<Harness />);
    expect(onBodyRender).not.toHaveBeenCalled();

    // Parent re-renders while closed must not mount the popup body.
    await userEvent.click(page.getByRole("button", { name: "Rerender 0" }));
    await expect.element(page.getByRole("button", { name: "Rerender 1" })).toBeVisible();
    expect(onBodyRender).not.toHaveBeenCalled();

    // Opening mounts the popup and renders its body.
    const opener = page.getByRole("button", { name: "Open dialog" });
    await userEvent.click(opener);
    await expect.element(page.getByRole("heading", { name: "Lazy dialog" })).toBeVisible();
    expect(onBodyRender).toHaveBeenCalled();

    // Closing dismisses the dialog and returns focus to the opener.
    await userEvent.keyboard("{Escape}");
    await expect
      .element(page.getByRole("heading", { name: "Lazy dialog" }))
      .not.toBeInTheDocument();
    await expect.element(opener).toHaveFocus();
  });

  it("opens uncontrolled Dialog via DialogTrigger", async () => {
    await using _screen = await render(
      <Dialog>
        <DialogTrigger render={<button type="button" />}>Trigger</DialogTrigger>
        <DialogPopup>
          <DialogTitle>Uncontrolled dialog</DialogTitle>
        </DialogPopup>
      </Dialog>,
    );

    await userEvent.click(page.getByRole("button", { name: "Trigger" }));
    await expect.element(page.getByRole("heading", { name: "Uncontrolled dialog" })).toBeVisible();
  });

  it("defers controlled AlertDialogPopup mounting until first open", async () => {
    const onBodyRender = vi.fn();

    function Body() {
      onBodyRender();
      return <AlertDialogDescription>Alert body</AlertDialogDescription>;
    }

    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>
            Open alert
          </button>
          <AlertDialog open={open} onOpenChange={setOpen}>
            <AlertDialogPopup>
              <AlertDialogTitle>Lazy alert</AlertDialogTitle>
              <Body />
              <AlertDialogClose render={<button type="button" />}>Dismiss</AlertDialogClose>
            </AlertDialogPopup>
          </AlertDialog>
        </div>
      );
    }

    await using _screen = await render(<Harness />);
    expect(onBodyRender).not.toHaveBeenCalled();

    await userEvent.click(page.getByRole("button", { name: "Open alert" }));
    await expect.element(page.getByRole("heading", { name: "Lazy alert" })).toBeVisible();
    expect(onBodyRender).toHaveBeenCalled();

    const dismiss = page.getByRole("button", { name: "Dismiss" });
    await expect.element(dismiss).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("heading", { name: "Lazy alert" })).not.toBeInTheDocument();

    // Reopening after close works cleanly.
    await userEvent.click(page.getByRole("button", { name: "Open alert" }));
    await expect.element(page.getByRole("heading", { name: "Lazy alert" })).toBeVisible();
  });
});
