import "~/index.css";

import { useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { CommandPaletteContent } from "./CommandPaletteContent";
import type { CommandPaletteGroup } from "./CommandPalette.logic";
import { CommandPaletteResults } from "./CommandPaletteResults";
import { ThreadCommandSubtitle } from "./ThreadCommandSubtitle";
import {
  Combobox,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "./ui/combobox";
import { Command, CommandDialog, CommandDialogPopup, CommandItem, CommandList } from "./ui/command";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";

it.each(["message match", "title match"] as const)(
  "isolates project and environment labels in a %s",
  async (kind) => {
    const projectTitle = "Review לתכנון המערכת";
    const environmentLabel = "MacBook";
    const group: CommandPaletteGroup = {
      label: "Threads",
      value: "threads",
      items: [
        {
          kind: "action",
          value: "thread",
          title: "Thread",
          icon: null,
          searchTerms: [],
          threadSearch: { title: "Thread", projectTitle, environmentLabel, activityAt: null },
          threadContentMatch: { source: "user", query: "Review", snippet: "Review this." },
          run: async () => {},
        },
      ],
    };
    await using screen = await render(
      kind === "message match" ? (
        <Command items={group.items}>
          <CommandPaletteResults
            groups={[group]}
            isActionsOnly={false}
            keybindings={[]}
            onExecuteItem={() => {}}
          />
        </Command>
      ) : (
        <ThreadCommandSubtitle
          project={null}
          projectTitle={projectTitle}
          environmentLabel={environmentLabel}
          branch={null}
          worktreePath={null}
          isCurrent={false}
        />
      ),
    );
    const project = screen.getByText(projectTitle, { exact: true });
    const environment = screen.getByText(environmentLabel, { exact: true });
    await expect.element(project).toBeVisible();
    expect(getComputedStyle(project.element()).direction).toBe("rtl");
    expect(getComputedStyle(environment.element()).direction).toBe("ltr");
    expect(project.element().getBoundingClientRect().right).toBeLessThan(
      environment.element().getBoundingClientRect().left,
    );
  },
);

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

function PaletteOverOpenSelect() {
  const [paletteOpen, setPaletteOpen] = useState(false);
  return (
    <>
      <Select defaultValue="off">
        <SelectTrigger aria-label="Thread notifications">
          <SelectValue />
        </SelectTrigger>
        <SelectPopup
          onKeyDown={(event) => {
            if (event.key === "k" && event.ctrlKey) setPaletteOpen(true);
          }}
        >
          <SelectItem value="off">Off</SelectItem>
          <SelectItem value="always">Always</SelectItem>
        </SelectPopup>
      </Select>
      <CommandDialog open={paletteOpen} onOpenChange={setPaletteOpen}>
        <CommandDialogPopup aria-label="Command palette">
          <CommandPaletteContent items={["Project A"]} inputProps={{ placeholder: "Search" }}>
            <CommandList>
              {(item: string) => (
                <CommandItem key={item} value={item}>
                  {item}
                </CommandItem>
              )}
            </CommandList>
          </CommandPaletteContent>
        </CommandDialogPopup>
      </CommandDialog>
    </>
  );
}

describe("CommandPaletteContent", () => {
  it("returns focus to the closed popup's trigger when the palette closes with Escape", async () => {
    await using _screen = await render(<PaletteOverOpenSelect />);
    const trigger = page.getByRole("combobox", { name: "Thread notifications" });
    await userEvent.click(trigger);
    await expect.element(page.getByRole("option", { name: "Off" })).toHaveFocus();

    await userEvent.keyboard("{Control>}k{/Control}");
    await expect.element(page.getByPlaceholder("Search")).toHaveFocus();

    await userEvent.keyboard("{Escape}");
    await expect.element(trigger).toHaveFocus();
  });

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
});
