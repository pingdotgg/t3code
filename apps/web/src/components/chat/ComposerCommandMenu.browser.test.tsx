import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { ComposerCommandMenu, type ComposerCommandItem } from "./ComposerCommandMenu";

const LONG = "A description long enough to be cut off in a narrow menu row";
const items: ComposerCommandItem[] = Array.from({ length: 30 }, (_, index) => ({
  id: `command:${index}`,
  type: "slash-command",
  command: "model",
  label: `/command-${index}`,
  description: `${LONG} ${index}`,
}));

function Menu(props: { activeItemId: string | null; loading?: boolean }) {
  return (
    <div className="w-80">
      <ComposerCommandMenu
        listId="suggestions"
        items={props.loading ? [] : items}
        resolvedTheme="light"
        isLoading={props.loading ?? false}
        triggerKind="slash-command"
        activeItemId={props.activeItemId}
        onHighlightedItemChange={() => {}}
        onSelect={() => {}}
      />
    </div>
  );
}

const tooltipText = () =>
  document.querySelector('[data-slot="tooltip-popup"]:not([data-ending-style])')?.textContent ??
  null;
const viewport = () => document.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;

it("closes the highlighted row's description tooltip when the menu scrolls", async () => {
  await using _screen = await render(<Menu activeItemId="command:0" />);
  await vi.waitFor(() => expect(tooltipText()).toBe(`${LONG} 0`));

  viewport().scrollTop = 40;
  await vi.waitFor(() => expect(tooltipText()).toBeNull());
});

it("keeps the tooltip open when highlighting scrolls a row into view", async () => {
  await using screen = await render(<Menu activeItemId="command:0" />);
  await vi.waitFor(() => expect(tooltipText()).toBe(`${LONG} 0`));

  const onScroll = vi.fn();
  viewport().addEventListener("scroll", onScroll);
  await screen.rerender(<Menu activeItemId="command:25" />);
  await vi.waitFor(() => expect(onScroll).toHaveBeenCalled());
  expect(tooltipText()).toBe(`${LONG} 25`);
});

it("closes the highlighted row's description tooltip when the pointer leaves it", async () => {
  await using screen = await render(
    <>
      <input aria-label="Composer" aria-controls="suggestions" />
      <Menu activeItemId="command:0" />
      <div>Outside</div>
    </>,
  );
  const row = screen.getByText("/command-0", { exact: true });
  await userEvent.click(screen.getByRole("textbox", { name: "Composer" }));
  await userEvent.hover(row);
  await vi.waitFor(() => expect(tooltipText()).toBe(`${LONG} 0`));

  await userEvent.hover(screen.getByText("Outside"));
  await vi.waitFor(() => expect(tooltipText()).toBeNull());

  await userEvent.hover(row);
  await vi.waitFor(() => expect(tooltipText()).toBe(`${LONG} 0`));
});

it("keeps the description closed when the pointer returns to the row while focus is elsewhere", async () => {
  await using screen = await render(
    <>
      <input aria-label="Composer" aria-controls="suggestions" />
      <button type="button">Stash</button>
      <Menu activeItemId="command:0" />
    </>,
  );
  const row = screen.getByText("/command-0", { exact: true });
  await userEvent.click(screen.getByRole("textbox", { name: "Composer" }));
  await userEvent.hover(row);
  await vi.waitFor(() => expect(tooltipText()).toBe(`${LONG} 0`));

  await userEvent.click(screen.getByRole("button", { name: "Stash" }));
  await vi.waitFor(() => expect(tooltipText()).toBeNull());

  await userEvent.hover(row);
  await expect.element(screen.getByRole("button", { name: "Stash" })).toHaveFocus();
  expect(tooltipText()).toBeNull();
});

it("closes the highlighted row's description tooltip when a modal dialog opens over the menu", async () => {
  await using screen = await render(<Menu activeItemId="command:0" />);
  await vi.waitFor(() => expect(tooltipText()).toBe(`${LONG} 0`));

  await screen.rerender(
    <>
      <Menu activeItemId="command:0" />
      <Dialog open>
        <DialogPopup>
          <DialogTitle>Usage</DialogTitle>
        </DialogPopup>
      </Dialog>
    </>,
  );
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
  await vi.waitFor(() => expect(tooltipText()).toBeNull());
});

it("closes the highlighted row's description tooltip when focus leaves the composer and reopens on return", async () => {
  await using screen = await render(
    <>
      <div>Outside</div>
      <input aria-label="Composer" aria-controls="suggestions" />
      <button type="button">Stash</button>
      <Menu activeItemId="command:0" />
    </>,
  );
  const composer = screen.getByRole("textbox", { name: "Composer" });
  await userEvent.click(composer);
  await vi.waitFor(() => expect(tooltipText()).toBe(`${LONG} 0`));

  await userEvent.click(screen.getByRole("button", { name: "Stash" }));
  await vi.waitFor(() => expect(tooltipText()).toBeNull());

  await userEvent.click(composer);
  await vi.waitFor(() => expect(tooltipText()).toBe(`${LONG} 0`));

  await userEvent.click(screen.getByText("Outside"));
  await vi.waitFor(() => expect(tooltipText()).toBeNull());
});

it("keeps descriptions closed when slash search results arrive after focus leaves", async () => {
  const tree = (loading: boolean) => (
    <>
      <input aria-label="Composer" aria-controls={loading ? undefined : "suggestions"} />
      <button type="button">Outside the composer</button>
      <Menu activeItemId={loading ? null : "command:0"} loading={loading} />
    </>
  );
  await using screen = await render(tree(true));
  const outside = screen.getByRole("button", { name: "Outside the composer" });
  await userEvent.click(screen.getByRole("textbox", { name: "Composer" }));
  await expect.element(screen.getByText("Searching workspace skills...")).toBeVisible();
  await userEvent.tab();
  await expect.element(outside).toHaveFocus();

  await screen.rerender(tree(false));
  await expect.element(screen.getByText("/command-0", { exact: true })).toBeVisible();
  await expect.element(outside).toHaveFocus();
  expect(tooltipText()).toBeNull();
});
