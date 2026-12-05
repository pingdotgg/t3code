import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { registerCommands } from "~/shortcuts/dispatcher";
import { act, render } from "../../../test/render";
import { Sheet, SheetPopup } from "~/components/ui/sheet";
import { DiffCommentAnnotation } from "./DiffCommentAnnotation";

it("leaves IME keys in a diff comment to the composition", async () => {
  const onCancel = vi.fn();
  const onComment = vi.fn();
  await using screen = await render(
    <DiffCommentAnnotation
      kind="draft"
      rangeLabel="3"
      text=""
      onCancel={onCancel}
      onComment={onComment}
    />,
  );
  const heard: Array<{ key: string; consumed: boolean }> = [];
  using _observer = {
    [Symbol.dispose]: registerCommands(
      {},
      { observe: (event, consumed) => heard.push({ key: event.key, consumed }) },
    ),
  };
  const draft = screen.getByRole("textbox", { name: "Comment on lines 3" });
  await draft.fill("Draft");

  for (const composing of [{ isComposing: true }, { keyCode: 229 }]) {
    for (const keys of [
      { key: "Escape" },
      { key: "Enter", ctrlKey: true },
      { key: "Enter", metaKey: true },
    ]) {
      const label = JSON.stringify({ ...keys, ...composing });
      const event = new KeyboardEvent("keydown", {
        ...keys,
        ...composing,
        bubbles: true,
        cancelable: true,
      });
      await act(() => draft.element().dispatchEvent(event));
      expect(event.defaultPrevented, label).toBe(false);
      // The right panel sheet and pull requests page close on an Escape that reaches them.
      expect(heard, label).toEqual([]);
    }
  }
  expect(onCancel).not.toHaveBeenCalled();
  expect(onComment).not.toHaveBeenCalled();

  await userEvent.keyboard("{Escape}");
  expect(onCancel).toHaveBeenCalledOnce();
  expect(heard).toEqual([]);

  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  expect(onComment).toHaveBeenCalledExactlyOnceWith("Draft");
});

it.each(["textbox", "button"] as const)(
  "Escape from a diff comment %s cancels the comment without closing the right panel sheet",
  async (target) => {
    const onCloseSheet = vi.fn();
    function Draft() {
      const [open, setOpen] = useState(true);
      if (!open) return null;
      return (
        <DiffCommentAnnotation
          kind="draft"
          rangeLabel="3"
          text=""
          focusOnMount={false}
          onCancel={() => setOpen(false)}
          onComment={() => {}}
        />
      );
    }
    await using _screen = await render(
      <Sheet
        open
        onOpenChange={(open) => {
          if (!open) onCloseSheet();
        }}
      >
        <SheetPopup transitionDurationMs={0} side="right" showCloseButton={false} keepMounted>
          <Draft />
        </SheetPopup>
      </Sheet>,
    );
    const draft = page.getByRole("textbox", { name: "Comment on lines 3" });
    await act(() => (draft.element() as HTMLElement).focus());
    if (target === "button") {
      await userEvent.tab();
      await expect.element(page.getByRole("button", { name: "Cancel" })).toHaveFocus();
    }

    await userEvent.keyboard("{Escape}");
    expect(onCloseSheet).not.toHaveBeenCalled();
    await expect.element(draft).not.toBeInTheDocument();

    await userEvent.keyboard("{Escape}");
    expect(onCloseSheet).toHaveBeenCalledOnce();
  },
);
