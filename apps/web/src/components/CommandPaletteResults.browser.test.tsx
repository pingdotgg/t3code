import "~/index.css";

import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { buildNestedSearchItems } from "./CommandPalette.logic";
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

  it("keeps a nested row's prefix before a longer RTL option name", async () => {
    const items = buildNestedSearchItems(
      [
        {
          kind: "submenu",
          value: "action:new-thread-in",
          title: "New thread in...",
          searchTerms: ["new thread"],
          icon: null,
          addonIcon: null,
          groups: [
            {
              value: "projects",
              label: "Projects",
              items: [
                {
                  kind: "action",
                  value: "new-thread-in:project",
                  title: rtlProjectName,
                  searchTerms: [rtlProjectName],
                  icon: null,
                  run: async () => {},
                },
              ],
            },
          ],
        },
      ],
      "مشروع",
    );
    const groups = [{ value: "actions", label: "Actions", items }];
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

    const option = page.getByRole("option", { name: /New thread in/ });
    await expect.element(option).toBeVisible();
    const leftOf = (text: string) => {
      const walker = document.createTreeWalker(option.element(), NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const start = walker.currentNode.textContent?.indexOf(text) ?? -1;
        if (start < 0) continue;
        const range = document.createRange();
        range.setStart(walker.currentNode, start);
        range.setEnd(walker.currentNode, start + text.length);
        return range.getBoundingClientRect().left;
      }
      throw new Error(`"${text}" is not in the row`);
    };
    expect(leftOf("New thread in")).toBeLessThan(leftOf(rtlProjectName));
  });

  it("cuts off a nested row's prefix that is wider than the row", async () => {
    await page.viewport(300, 600);
    const items = buildNestedSearchItems(
      [
        {
          kind: "submenu",
          value: "action:change-appearance",
          title: "Изменить оформление",
          searchTerms: [],
          icon: null,
          addonIcon: null,
          groups: [
            {
              value: "appearance",
              label: "Оформление",
              items: [
                {
                  kind: "action",
                  value: "appearance:system",
                  title: "Системная",
                  searchTerms: [],
                  icon: null,
                  titleTrailingContent: <span className="w-40 shrink-0">Текущая</span>,
                  run: async () => {},
                },
              ],
            },
          ],
        },
      ],
      "Системная",
    );
    const groups = [{ value: "actions", label: "Actions", items }];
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

    const prefix = page.getByText("Изменить оформление:");
    await expect.element(prefix).toBeVisible();
    expect(prefix.element().getBoundingClientRect().right).toBeLessThanOrEqual(
      page.getByText("Текущая").element().getBoundingClientRect().left,
    );
  });
});
