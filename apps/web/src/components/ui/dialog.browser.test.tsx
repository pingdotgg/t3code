import { useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { requestConfirmDialog, resetConfirmDialogForTests } from "~/confirmDialog";
import { act, render } from "../../../test/render";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { Dialog, DialogPopup, DialogTitle, DialogTrigger, useDialogRootOpen } from "./dialog";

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

describe("dialog popup mounting", () => {
  it("mounts a controlled dialog on first open and returns focus to its opener", async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Open dialog
          </button>
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogPopup>
              <DialogTitle>Controlled dialog</DialogTitle>
            </DialogPopup>
          </Dialog>
        </>
      );
    }

    await using _screen = await render(<Harness />);
    const opener = page.getByRole("button", { name: "Open dialog" });
    for (let round = 0; round < 2; round++) {
      await userEvent.click(opener);
      await expect.element(page.getByRole("heading", { name: "Controlled dialog" })).toBeVisible();
      await userEvent.keyboard("{Escape}");
      await expect
        .element(page.getByRole("heading", { name: "Controlled dialog" }))
        .not.toBeInTheDocument();
      await expect.element(opener).toHaveFocus();
    }
  });

  it("opens an uncontrolled dialog from its trigger", async () => {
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

  it("plays the entry transition and returns focus when a root mounts on first open", async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      const rootOpen = useDialogRootOpen(open);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Open dialog
          </button>
          {rootOpen === null ? null : (
            <Dialog open={rootOpen} onOpenChange={setOpen}>
              <DialogPopup>
                <DialogTitle>Lazy root dialog</DialogTitle>
              </DialogPopup>
            </Dialog>
          )}
        </>
      );
    }

    await using _screen = await render(<Harness />);
    let sawStartingStyle = false;
    const observer = new MutationObserver(() => {
      sawStartingStyle ||=
        document.querySelector('[data-slot="dialog-popup"][data-starting-style]') !== null;
    });
    observer.observe(document.body, { subtree: true, childList: true, attributes: true });
    await userEvent.click(page.getByRole("button", { name: "Open dialog" }));
    await expect.element(page.getByRole("heading", { name: "Lazy root dialog" })).toBeVisible();
    observer.disconnect();
    expect(sawStartingStyle).toBe(true);

    const opener = page.getByRole("button", { name: "Open dialog" });
    for (let round = 0; round < 2; round++) {
      await userEvent.keyboard("{Escape}");
      await expect
        .element(page.getByRole("heading", { name: "Lazy root dialog" }))
        .not.toBeInTheDocument();
      await expect.element(opener).toHaveFocus();
      if (round === 0) {
        await userEvent.click(opener);
        await expect.element(page.getByRole("heading", { name: "Lazy root dialog" })).toBeVisible();
      }
    }
  });
});
