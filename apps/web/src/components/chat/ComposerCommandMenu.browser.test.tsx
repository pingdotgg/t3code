import "~/index.css";

import { useRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import {
  type ComposerCommandItem,
  ComposerCommandMenu,
  composerSuggestionOptionId,
} from "./ComposerCommandMenu";
import { createComposerMenuHighlight } from "./composerMenuHighlight";

const UNAVAILABLE = "Pull requests are not available for this project.";
const NO_ITEMS: ComposerCommandItem[] = [];

function Composer({
  highlight = createComposerMenuHighlight(),
  items = NO_ITEMS,
}: {
  highlight?: ReturnType<typeof createComposerMenuHighlight>;
  items?: ComposerCommandItem[];
}) {
  const composerFormRef = useRef<HTMLFormElement>(null);
  const [open, setOpen] = useState(true);
  return (
    <div>
      <button type="button">Conversation</button>
      <form ref={composerFormRef}>
        <textarea
          aria-label="Message"
          aria-controls="composer-suggestions"
          autoFocus
          defaultValue="#"
        />
      </form>
      {open && (
        <ComposerCommandMenu
          listId="composer-suggestions"
          composerFormRef={composerFormRef}
          items={items}
          resolvedTheme="light"
          isLoading={false}
          triggerKind="pull-request"
          emptyStateText={UNAVAILABLE}
          highlight={highlight}
          searchKey="#"
          onSelect={() => {}}
          onDismiss={() => setOpen(false)}
        />
      )}
    </div>
  );
}

it("closes on a click outside the drawer and the composer, and stays open on clicks inside them", async () => {
  await using _ = await render(<Composer />);
  const notice = page.getByText(UNAVAILABLE);

  await notice.click();
  await page.getByRole("textbox", { name: "Message" }).click();
  await expect.element(notice).toBeVisible();

  await page.getByRole("button", { name: "Conversation" }).click();
  await expect.element(notice).not.toBeInTheDocument();
});

it("keeps the highlighted row mounted off screen and reopens its description after a scroll closed it", async () => {
  const items = Array.from({ length: 80 }, (_, index): ComposerCommandItem => {
    const path = `${"nested-directory/".repeat(20)}${index}`;
    return {
      id: `path:${index}`,
      type: "path",
      path,
      pathKind: "file",
      searchTarget: { environmentId: null, cwd: null, query: null },
      label: `file-${index}`,
      description: path,
    };
  });
  const highlight = createComposerMenuHighlight();
  const moveTo = (index: number) =>
    highlight.setState({ highlightedItemId: items[index]!.id, highlightedSearchKey: "#" });
  await using _ = await render(<Composer highlight={highlight} items={items} />);
  const expectTooltips = (...descriptions: string[]) =>
    vi.waitFor(() => {
      const popups = document.querySelectorAll('[data-slot="tooltip-popup"][data-open]');
      expect([...popups].map((popup) => popup.textContent)).toEqual(descriptions);
    });
  // Only the highlighted row pays for a tooltip, open or not.
  const expectOnlyTriggerIn = (index: number) => {
    const triggers = document.querySelectorAll(
      '[data-composer-command-drawer] [data-slot="tooltip-trigger"]',
    );
    expect([...triggers].map((trigger) => trigger.closest('[role="option"]')?.id)).toEqual([
      composerSuggestionOptionId("composer-suggestions", items[index]!.id),
    ]);
  };
  await expectTooltips(items[0]!.description);
  expectOnlyTriggerIn(0);

  moveTo(79);
  await expectTooltips(items[79]!.description);
  expectOnlyTriggerIn(79);
  const viewport = document.querySelector('[data-slot="scroll-area-viewport"]')!;
  expect(viewport.scrollTop).toBeGreaterThan(0);

  viewport.scrollTop = 0;
  await expectTooltips();
  await expect.element(page.getByText("file-0", { exact: true })).toBeVisible();
  const row = document.getElementById(
    composerSuggestionOptionId("composer-suggestions", "path:79"),
  );
  expect(row?.getAttribute("aria-selected")).toBe("true");

  moveTo(78);
  await expectTooltips(items[78]!.description);
  moveTo(79);
  await expectTooltips(items[79]!.description);
});
