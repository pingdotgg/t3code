import "~/index.css";

import { useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { CommandPaletteContent } from "./CommandPaletteContent";
import { CommandDialog, CommandDialogPopup, CommandItem, CommandList } from "./ui/command";

function SubmenuPalette() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <CommandDialog open={open} onOpenChange={setOpen}>
        <CommandDialogPopup aria-label="Command palette">
          <CommandPaletteContent
            items={["Project A"]}
            inputProps={{
              placeholder: "Search projects",
              startAddon: (
                <button type="button" aria-label="Back">
                  Back
                </button>
              ),
            }}
          >
            <CommandList>
              {(item: string) => <CommandItem value={item}>{item}</CommandItem>}
            </CommandList>
          </CommandPaletteContent>
        </CommandDialogPopup>
      </CommandDialog>
    </>
  );
}

function DisabledPalette(props: { readonly disabled: boolean; readonly showButton: boolean }) {
  const [open, setOpen] = useState(false);
  const [count, setCount] = useState(0);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <CommandDialog open={open} onOpenChange={setOpen}>
        <CommandDialogPopup aria-label="Command palette">
          <CommandPaletteContent
            items={["Project A"]}
            footerTrailing={
              props.showButton ? (
                <button type="button" onClick={() => setCount((current) => current + 1)}>
                  Rerender {count}
                </button>
              ) : null
            }
            inputProps={{ disabled: props.disabled, placeholder: "Search projects" }}
          >
            <CommandList>
              {(item: string) => <CommandItem value={item}>{item}</CommandItem>}
            </CommandList>
          </CommandPaletteContent>
        </CommandDialogPopup>
      </CommandDialog>
    </>
  );
}

describe("CommandPaletteContent", () => {
  it("focuses the search input, not the Back button, when it opens into a submenu", async () => {
    await using _screen = await render(<SubmenuPalette />);

    await userEvent.click(page.getByRole("button", { name: "Open" }));

    await expect.element(page.getByPlaceholder("Search projects")).toHaveFocus();
  });

  it("moves focus between the dialog and input as disabled changes without stealing button focus", async () => {
    await using screen = await render(<DisabledPalette disabled showButton={false} />);

    await userEvent.click(page.getByRole("button", { name: "Open" }));
    const dialog = page.getByRole("dialog", { name: "Command palette" });
    const input = page.getByPlaceholder("Search projects");
    await expect.element(dialog).toHaveFocus();
    await expect.element(input).toBeDisabled();

    await screen.rerender(<DisabledPalette disabled={false} showButton={false} />);
    await expect.element(input).toBeEnabled();
    await expect.element(input).toHaveFocus();

    await screen.rerender(<DisabledPalette disabled showButton={false} />);
    await expect.element(input).toBeDisabled();
    await expect.element(dialog).toHaveFocus();

    await screen.rerender(<DisabledPalette disabled showButton />);
    await userEvent.click(page.getByRole("button", { name: "Rerender 0" }));
    await expect.element(page.getByRole("button", { name: "Rerender 1" })).toHaveFocus();

    await screen.rerender(<DisabledPalette disabled={false} showButton />);
    await expect.element(page.getByRole("button", { name: "Rerender 1" })).toHaveFocus();

    await userEvent.click(page.getByRole("button", { name: "Rerender 1" }));
    await expect.element(page.getByRole("button", { name: "Rerender 2" })).toHaveFocus();

    await screen.rerender(<DisabledPalette disabled showButton />);
    await expect.element(page.getByRole("button", { name: "Rerender 2" })).toHaveFocus();
  });
});
