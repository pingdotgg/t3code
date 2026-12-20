import { useState } from "react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { RightPanelSheet } from "../RightPanelSheet";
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
      <RightPanelSheet animationDurationMs={0} open onClose={onCloseSheet}>
        <Draft />
      </RightPanelSheet>,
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

it("Escape from a diff comment draft in another window cancels the comment", async () => {
  const iframe = document.createElement("iframe");
  document.body.append(iframe);
  using _iframe = { [Symbol.dispose]: () => iframe.remove() };
  const frameWindow = iframe.contentWindow as typeof window | null;
  const frameDocument = iframe.contentDocument;
  if (!frameWindow || !frameDocument) throw new Error("missing iframe document");

  const onCancel = vi.fn();
  const onParentKeyDown = vi.fn();
  await using _screen = await render(
    createPortal(
      <div onKeyDown={onParentKeyDown}>
        <DiffCommentAnnotation
          kind="draft"
          rangeLabel="3"
          text=""
          focusOnMount={false}
          onCancel={onCancel}
          onComment={() => {}}
        />
      </div>,
      frameDocument.body,
    ),
  );
  const textarea = frameDocument.querySelector("textarea");
  if (!textarea) throw new Error("missing draft textarea");
  expect(textarea).not.toBeInstanceOf(window.Node);

  await act(() => textarea.focus());
  const event = new frameWindow.KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: true,
  });
  await act(() => {
    textarea.dispatchEvent(event);
  });

  expect(onCancel).toHaveBeenCalledOnce();
  expect(event.defaultPrevented).toBe(true);
  expect(onParentKeyDown).not.toHaveBeenCalled();
});

const RTL_COMMENT_WITH_CODE = "استخدم `const user = await fetchUser(id)` هنا";

it("lays a right-to-left diff comment draft with inline code out right to left", async () => {
  await using _screen = await render(
    <DiffCommentAnnotation
      kind="draft"
      rangeLabel="3"
      text={RTL_COMMENT_WITH_CODE}
      focusOnMount={false}
      onTextChange={() => {}}
      onCancel={() => {}}
      onComment={() => {}}
    />,
  );
  await expect
    .element(page.getByRole("textbox", { name: "Comment on lines 3" }))
    .toHaveAttribute("dir", "rtl");
});

it("lays a right-to-left diff comment with inline code out right to left", async () => {
  await using _screen = await render(
    <DiffCommentAnnotation
      kind="comment"
      rangeLabel="3"
      text={RTL_COMMENT_WITH_CODE}
      onCancel={() => {}}
      onComment={() => {}}
    />,
  );
  await expect.element(page.getByText(RTL_COMMENT_WITH_CODE)).toHaveAttribute("dir", "rtl");
});
