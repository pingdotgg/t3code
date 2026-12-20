import "~/index.css";

import { useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { CommandPaletteContent } from "./CommandPaletteContent";
import {
  Combobox,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "./ui/combobox";
import { CommandDialog, CommandDialogPopup, CommandItem, CommandList } from "./ui/command";

function LongPalette() {
  const items = Array.from({ length: 40 }, (_, index) => `Project ${index}`);
  return (
    <CommandDialog open>
      <CommandDialogPopup aria-label="Command palette">
        <CommandPaletteContent items={items} inputProps={{ placeholder: "Search projects" }}>
          <CommandList>
            {(item: string) => <CommandItem value={item}>{item}</CommandItem>}
          </CommandList>
        </CommandPaletteContent>
      </CommandDialogPopup>
    </CommandDialog>
  );
}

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

function DisabledInputPalette() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <CommandDialog open={open} onOpenChange={setOpen}>
        <CommandDialogPopup aria-label="File picker">
          <CommandPaletteContent
            inputProps={{ disabled: true, placeholder: "Search files…" }}
            mode="none"
            value=""
          >
            <div>Open a project to search its files.</div>
          </CommandPaletteContent>
        </CommandDialogPopup>
      </CommandDialog>
    </>
  );
}

function SwapToDisabledInputPalette() {
  const [mode, setMode] = useState<"command" | "files">("command");
  return (
    // Base UI's focusout restore only fires on DOM removal in Chromium, not Firefox/WebKit.
    <CommandDialog open disablePointerDismissal>
      <CommandDialogPopup aria-label={mode === "command" ? "Command palette" : "File picker"}>
        {mode === "command" ? (
          <CommandPaletteContent
            key="command"
            items={["Go to file"]}
            inputProps={{
              placeholder: "Search commands",
              onKeyDown: (event) => {
                if (event.key === "p" && event.ctrlKey) {
                  event.preventDefault();
                  setMode("files");
                }
              },
            }}
          >
            <CommandList>
              {(item: string) => <CommandItem value={item}>{item}</CommandItem>}
            </CommandList>
          </CommandPaletteContent>
        ) : (
          <CommandPaletteContent
            key="files"
            inputProps={{ disabled: true, placeholder: "Search files…" }}
            mode="none"
            value=""
          >
            <div>Open a project to search its files.</div>
          </CommandPaletteContent>
        )}
      </CommandDialogPopup>
    </CommandDialog>
  );
}

function PaletteOverOpenCombobox() {
  const [paletteOpen, setPaletteOpen] = useState(false);
  return (
    <>
      <Combobox items={["main"]}>
        <ComboboxTrigger>Branch</ComboboxTrigger>
        <ComboboxPopup>
          <ComboboxSearchInput
            aria-label="Search refs"
            onKeyDown={(event) => {
              if (event.key === "k" && event.ctrlKey) setPaletteOpen(true);
            }}
          />
          <ComboboxList>
            {(item: string) => (
              <ComboboxItem key={item} value={item}>
                {item}
              </ComboboxItem>
            )}
          </ComboboxList>
        </ComboboxPopup>
      </Combobox>
      <CommandDialog open={paletteOpen} onOpenChange={setPaletteOpen}>
        <CommandDialogPopup aria-label="Command palette">
          <CommandPaletteContent items={["Project A"]} inputProps={{ placeholder: "Search" }}>
            <CommandList>
              {(item: string) => <CommandItem value={item}>{item}</CommandItem>}
            </CommandList>
          </CommandPaletteContent>
        </CommandDialogPopup>
      </CommandDialog>
    </>
  );
}

function DisabledPalette(props: { readonly disabled: boolean; readonly footerAction?: boolean }) {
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
            footerTrailing={
              props.footerAction ? <button type="button">Footer action</button> : null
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
  it("closes a popup whose search field had focus when the palette opened from the keyboard", async () => {
    await using _screen = await render(<PaletteOverOpenCombobox />);
    await userEvent.click(page.getByText("Branch"));
    await expect.element(page.getByLabelText("Search refs")).toHaveFocus();
    await expect.element(page.getByRole("option", { name: "main" })).toBeVisible();

    await userEvent.keyboard("{Control>}k{/Control}");

    await expect.element(page.getByPlaceholder("Search")).toHaveFocus();
    // The modal palette hides the page from role queries, so look for the picker in the DOM.
    await expect.poll(() => document.querySelector('[data-slot="combobox-positioner"]')).toBeNull();
  });

  it("focuses the search input, not the Back button, when it opens into a submenu", async () => {
    await using _screen = await render(<SubmenuPalette />);

    await userEvent.click(page.getByRole("button", { name: "Open" }));

    await expect.element(page.getByPlaceholder("Search projects")).toHaveFocus();
  });

  it("focuses the dialog popup when its search input is disabled", async () => {
    await using _screen = await render(<DisabledInputPalette />);

    await userEvent.click(page.getByRole("button", { name: "Open" }));

    await expect.element(page.getByRole("dialog", { name: "File picker" })).toHaveFocus();
  });

  it("focuses the dialog popup when an open palette swaps to a disabled search input", async () => {
    await using _screen = await render(<SwapToDisabledInputPalette />);
    await expect.element(page.getByPlaceholder("Search commands")).toHaveFocus();

    await userEvent.keyboard("{Control>}p{/Control}");

    await expect.element(page.getByRole("dialog", { name: "File picker" })).toHaveFocus();
  });

  it.each([
    { height: 900, top: 225 },
    { height: 620, top: 138 },
  ])("sits low without shrinking in a $height px tall window", async ({ height, top }) => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1440, height);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    await using _screen = await render(<LongPalette />);

    const popup = page.getByRole("dialog", { name: "Command palette" });
    await expect.element(popup).toBeVisible();
    await expect
      .poll(() => {
        const bounds = popup.element().getBoundingClientRect();
        return { top: Math.round(bounds.top), height: Math.round(bounds.height) };
      })
      .toEqual({ top, height: 420 });
  });

  it("follows the search input as it is enabled and disabled, but leaves other focus alone", async () => {
    await using screen = await render(<DisabledPalette disabled />);

    await userEvent.click(page.getByRole("button", { name: "Open" }));
    const dialog = page.getByRole("dialog", { name: "Command palette" });
    const input = page.getByPlaceholder("Search projects");
    await expect.element(dialog).toHaveFocus();

    await screen.rerender(<DisabledPalette disabled={false} />);
    await expect.element(input).toHaveFocus();

    await screen.rerender(<DisabledPalette disabled />);
    await expect.element(dialog).toHaveFocus();

    await screen.rerender(<DisabledPalette disabled footerAction />);
    const footerAction = page.getByRole("button", { name: "Footer action" });
    await userEvent.click(footerAction);
    await screen.rerender(<DisabledPalette disabled={false} footerAction />);
    await expect.element(footerAction).toHaveFocus();
  });
});
