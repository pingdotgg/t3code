import { useRef, useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { requestConfirmDialog, resetConfirmDialogForTests } from "~/confirmDialog";
import { act, render } from "../../../test/render";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { Dialog, DialogPopup } from "./dialog";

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

describe("dialog return focus with autoFocus", () => {
  it("returns focus to the opener for conditionally mounted and controlled dialogs", async () => {
    function Harness() {
      const [mountedOpen, setMountedOpen] = useState(false);
      const [controlledOpen, setControlledOpen] = useState(false);
      const customTargetRef = useRef<HTMLButtonElement>(null);
      const [customOpen, setCustomOpen] = useState(false);
      const handoffTargetRef = useRef<HTMLButtonElement>(null);
      const [handoffOpen, setHandoffOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setMountedOpen(true)}>
            Open mounted
          </button>
          <button type="button" onClick={() => setControlledOpen(true)}>
            Open controlled
          </button>
          <button type="button" onClick={() => setCustomOpen(true)}>
            Open custom
          </button>
          <button type="button" ref={customTargetRef}>
            Custom return target
          </button>
          <button type="button" onClick={() => setHandoffOpen(true)}>
            Open handoff
          </button>
          <button type="button" ref={handoffTargetRef}>
            Handoff target
          </button>
          {mountedOpen ? (
            <Dialog open onOpenChange={(next) => !next && setMountedOpen(false)}>
              <DialogPopup>
                <input aria-label="Mounted input" autoFocus />
              </DialogPopup>
            </Dialog>
          ) : null}
          <Dialog open={controlledOpen} onOpenChange={setControlledOpen}>
            <DialogPopup>
              <input aria-label="Controlled input" autoFocus />
            </DialogPopup>
          </Dialog>
          <Dialog open={customOpen} onOpenChange={setCustomOpen}>
            <DialogPopup finalFocus={customTargetRef}>
              <input aria-label="Custom input" autoFocus />
            </DialogPopup>
          </Dialog>
          <Dialog open={handoffOpen} onOpenChange={setHandoffOpen}>
            <DialogPopup>
              <input aria-label="Handoff input" autoFocus />
              <button
                type="button"
                onClick={() => {
                  handoffTargetRef.current?.focus();
                  setHandoffOpen(false);
                }}
              >
                Focus elsewhere and close
              </button>
            </DialogPopup>
          </Dialog>
        </>
      );
    }

    await using screen = await render(<Harness />);

    const openMounted = screen.getByRole("button", { name: "Open mounted" });
    openMounted.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("textbox", { name: "Mounted input" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect.element(openMounted).toHaveFocus();

    const openControlled = screen.getByRole("button", { name: "Open controlled" });
    openControlled.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("textbox", { name: "Controlled input" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect.element(openControlled).toHaveFocus();

    const openCustom = screen.getByRole("button", { name: "Open custom" });
    openCustom.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("textbox", { name: "Custom input" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect
      .element(screen.getByRole("button", { name: "Custom return target" }))
      .toHaveFocus();

    const openHandoff = screen.getByRole("button", { name: "Open handoff" });
    openHandoff.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("textbox", { name: "Handoff input" })).toHaveFocus();
    await page.getByRole("button", { name: "Focus elsewhere and close" }).click();
    await expect.element(screen.getByRole("button", { name: "Handoff target" })).toHaveFocus();
  });
});
