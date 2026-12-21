import "~/index.css";

import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { CommandPaletteContent } from "./CommandPaletteContent";
import { CommandPaletteResults } from "./CommandPaletteResults";
import { CommandDialog, CommandDialogPopup } from "./ui/command";

const rtlProjectName = "مشروع تجريبي طويل جدا";

describe("CommandPaletteResults", () => {
  it("gives an RTL inline description its own direction", async () => {
    const groups = [
      {
        value: "actions",
        label: "Actions",
        items: [
          {
            kind: "action" as const,
            value: "new-thread",
            title: "New thread",
            description: rtlProjectName,
            searchTerms: ["New thread"],
            icon: null,
            run: async () => {},
          },
        ],
      },
    ];
    await using _screen = await render(
      <CommandDialog open>
        <CommandDialogPopup aria-label="Command palette">
          <CommandPaletteContent items={groups} inputProps={{}}>
            <CommandPaletteResults
              groups={groups}
              isActionsOnly={false}
              keybindings={[]}
              onExecuteItem={() => {}}
            />
          </CommandPaletteContent>
        </CommandDialogPopup>
      </CommandDialog>,
    );

    await expect.element(page.getByText(rtlProjectName)).toHaveAttribute("dir", "rtl");
  });
});
