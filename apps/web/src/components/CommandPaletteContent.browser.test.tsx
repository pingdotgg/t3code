import "~/index.css";

import { useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { CommandPaletteContent } from "./CommandPaletteContent";
import type { CommandPaletteGroup } from "./CommandPalette.logic";
import { CommandPaletteResults } from "./CommandPaletteResults";
import { ThreadCommandSubtitle } from "./ThreadCommandSubtitle";
import { Command, CommandDialog, CommandDialogPopup, CommandItem, CommandList } from "./ui/command";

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

describe("CommandPaletteContent", () => {
  it("focuses the search input, not the Back button, when it opens into a submenu", async () => {
    await using _screen = await render(<SubmenuPalette />);

    await userEvent.click(page.getByRole("button", { name: "Open" }));

    await expect.element(page.getByPlaceholder("Search projects")).toHaveFocus();
  });
});
