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

  it("omits the icon slot for null icons while keeping it for rendered icons", async () => {
    const groups = [
      {
        value: "actions",
        label: "Actions",
        items: [
          {
            kind: "action" as const,
            value: "null-icon",
            title: "Null icon action",
            searchTerms: ["Null icon action"],
            icon: null,
            run: async () => {},
          },
          {
            kind: "action" as const,
            value: "undefined-icon",
            title: "Undefined icon action",
            searchTerms: ["Undefined icon action"],
            icon: undefined,
            run: async () => {},
          },
          {
            kind: "action" as const,
            value: "with-icon",
            title: "With icon action",
            searchTerms: ["With icon action"],
            icon: <svg data-testid="row-icon" width="16" height="16" />,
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

    const nullTitle = page.getByText("Null icon action");
    const undefinedTitle = page.getByText("Undefined icon action");
    const withIconTitle = page.getByText("With icon action");
    await expect.element(nullTitle).toBeVisible();
    await expect.element(undefinedTitle).toBeVisible();
    await expect.element(withIconTitle).toBeVisible();

    const rowGeometry = (titleEl: Element) => {
      const titleWrapper = titleEl.parentElement!;
      const grid = titleWrapper.parentElement!;
      return {
        childCount: grid.children.length,
        hasIconChild: grid.children[0]?.querySelector('[data-testid="row-icon"]') !== null,
        leadingOffset:
          titleWrapper.getBoundingClientRect().left - grid.getBoundingClientRect().left,
      };
    };

    const nullRow = rowGeometry(nullTitle.element());
    const undefinedRow = rowGeometry(undefinedTitle.element());
    const withIconRow = rowGeometry(withIconTitle.element());

    expect(nullRow.childCount).toBe(1);
    expect(undefinedRow.childCount).toBe(1);
    expect(nullRow.leadingOffset).toBe(0);
    expect(nullRow.leadingOffset).toBe(undefinedRow.leadingOffset);
    expect(withIconRow.childCount).toBe(2);
    expect(withIconRow.hasIconChild).toBe(true);
    expect(withIconRow.leadingOffset).toBeGreaterThan(0);
  });
});
