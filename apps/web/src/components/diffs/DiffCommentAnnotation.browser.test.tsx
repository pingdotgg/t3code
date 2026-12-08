import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { Sheet, SheetPopup } from "~/components/ui/sheet";
import { DiffCommentAnnotation } from "./DiffCommentAnnotation";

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
