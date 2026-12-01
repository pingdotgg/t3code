import { useRef, useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { Dialog, DialogPopup } from "../ui/dialog";
import { ComposerStashMenu } from "./ComposerStashMenu";

function Composer({
  dialog = false,
  disabled = false,
  initialOpen = true,
}: {
  dialog?: boolean;
  disabled?: boolean;
  initialOpen?: boolean;
}) {
  const composerFormRef = useRef<HTMLFormElement>(null);
  const [entries, setEntries] = useState(
    ["first", "second"].map((id) => ({
      id,
      createdAt: "2026-10-01T00:00:00.000Z",
      prompt: `${id} prompt`,
      attachments: [],
      droppedImageNames: [],
    })),
  );
  const [draft, setDraft] = useState("Unsent draft");
  const [open, setOpen] = useState(initialOpen);
  const [dialogOpen, setDialogOpen] = useState(dialog);
  const [answer, setAnswer] = useState<string | null>(null);
  return (
    <>
      <div tabIndex={-1} role="region" aria-label="Message timeline" />
      <form ref={composerFormRef}>
        <textarea
          aria-label="Message"
          disabled={disabled}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
        />
        <button type="button" onClick={() => setAnswer("Continue")}>
          Continue
        </button>
        <p role="status">{answer ? `Selected: ${answer}` : "Choose an answer"}</p>
      </form>
      <input aria-label="Search threads" />
      <button
        type="button"
        data-prompt-stash-badge="true"
        aria-label={`Stashed prompts: ${entries.length}. Open stash.`}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => setOpen((current) => !current)}
      >
        Open stash
      </button>
      {open && (
        <ComposerStashMenu
          composerFormRef={composerFormRef}
          entries={entries}
          stashShortcutLabel="Ctrl+S"
          onRestore={(entry) => {
            setDraft(entry.prompt);
            setEntries((current) => current.filter(({ id }) => id !== entry.id));
            setOpen(false);
          }}
          onDelete={(entry) => {
            setEntries((current) => current.filter(({ id }) => id !== entry.id));
            if (entries.length === 1) setOpen(false);
          }}
          onClose={() => setOpen(false)}
        />
      )}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogPopup aria-label="Command palette">
          <input aria-label="Search commands" />
        </DialogPopup>
      </Dialog>
    </>
  );
}

const editor = () => page.getByRole("textbox", { name: "Message" });
const stash = () => page.getByRole("list", { name: "Stashed prompts" });
const press = (keys: string) => userEvent.keyboard(keys);
const focus = (element: Element) => act(async () => (element as HTMLElement).focus());

it("leaves dialog, unrelated input and question button shortcuts alone while the stash is open", async () => {
  await using _screen = await render(<Composer dialog />);
  const input = page.getByRole("textbox", { name: "Search commands" }).element();
  await focus(input);

  for (const key of [
    { key: "ArrowDown" },
    { key: "ArrowUp" },
    { key: "Enter" },
    { key: "Backspace", ctrlKey: true },
    { key: "Backspace", metaKey: true },
  ]) {
    const event = new KeyboardEvent("keydown", { ...key, bubbles: true, cancelable: true });
    await act(async () => {
      input.dispatchEvent(event);
    });
    expect(event.defaultPrevented, key.key).toBe(false);
  }

  await press("{Escape}");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(stash().element().textContent).toContain("first prompt");
  expect(stash().element().textContent).toContain("second prompt");
  await expect.element(editor()).toHaveValue("Unsent draft");

  await focus(page.getByRole("textbox", { name: "Search threads" }).element());
  await press("{ArrowDown}{Enter}{Control>}{Backspace}{/Control}{Meta>}{Backspace}{/Meta}{Escape}");
  expect(stash().element().textContent).toContain("first prompt");
  expect(stash().element().textContent).toContain("second prompt");
  await expect.element(editor()).toHaveValue("Unsent draft");

  await focus(page.getByRole("button", { name: "Continue", exact: true }).element());
  await press("{Enter}");
  expect(page.getByRole("status").element().textContent).toBe("Selected: Continue");
  expect(stash().element().textContent).toContain("first prompt");
  expect(stash().element().textContent).toContain("second prompt");
  await press("{Control>}{Backspace}{/Control}{Meta>}{Backspace}{/Meta}");
  expect(stash().element().textContent).toContain("first prompt");
  expect(stash().element().textContent).toContain("second prompt");
  await expect.element(editor()).toHaveValue("Unsent draft");
});

it("leaves IME composition keys in the composer alone while the stash is open", async () => {
  for (const composing of [{ isComposing: true }, { keyCode: 229 }]) {
    for (const key of ["ArrowDown", "Enter", "Escape"]) {
      await using _screen = await render(<Composer />);
      const textarea = editor().element();
      await focus(textarea);
      const event = new KeyboardEvent("keydown", {
        key,
        ...composing,
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        textarea.dispatchEvent(event);
      });
      expect(event.defaultPrevented, `${key} ${JSON.stringify(composing)}`).toBe(false);
      await expect.element(stash()).toBeInTheDocument();
      await expect.element(editor()).toHaveValue("Unsent draft");
    }
  }

  await using _control = await render(<Composer />);
  await focus(editor().element());
  await press("{Enter}");
  await expect.element(editor()).toHaveValue("first prompt");
});

it("restores the highlighted prompt on Enter from the stash badge while keeping drawer button Enter native", async () => {
  await using _screen = await render(<Composer initialOpen={false} />);
  const badge = page.getByRole("button", { name: /Open stash/ }).element();
  await focus(badge);
  await press("{Enter}");
  await expect.element(stash()).toBeInTheDocument();

  await press("{ArrowDown}{Enter}");
  await expect.element(editor()).toHaveValue("second prompt");
  await expect.element(stash()).not.toBeInTheDocument();

  await focus(badge);
  await press("{Enter}");
  await expect.element(stash()).toBeInTheDocument();
  await focus(page.getByRole("button", { name: "Delete stashed prompt" }).element());
  await press("{Enter}");
  await expect.element(stash()).not.toBeInTheDocument();
  await expect.element(editor()).toHaveValue("second prompt");
});

it.each([false, true])(
  "takes stash keys after opening from the timeline or a button (disabled composer: %s)",
  async (disabled) => {
    await using _screen = await render(<Composer initialOpen={false} disabled={disabled} />);
    const timeline = page.getByRole("region", { name: "Message timeline" }).element();
    const badge = page.getByRole("button", { name: /Open stash/ });

    await focus(timeline);
    await userEvent.click(badge);
    await expect.element(stash()).toBeInTheDocument();
    await press("{Escape}");
    await expect.element(stash()).not.toBeInTheDocument();

    await focus(page.getByRole("button", { name: "Continue", exact: true }).element());
    await userEvent.click(badge);
    await expect.element(stash()).toBeInTheDocument();
    await press("{ArrowDown}{Enter}");
    await expect.element(editor()).toHaveValue("second prompt");
    await expect.element(stash()).not.toBeInTheDocument();
    expect(page.getByRole("status").element().textContent).toBe("Choose an answer");
  },
);

it.each(["close button", "stash badge", "last deletion", "outside text", "outside input"] as const)(
  "handles focus when the focused drawer closes via %s",
  async (closeVia) => {
    await using _screen = await render(<Composer initialOpen={false} disabled />);
    const timeline = page.getByRole("region", { name: "Message timeline" });
    const badge = page.getByRole("button", { name: /Open stash/ });
    const search = page.getByRole("textbox", { name: "Search threads" });
    await focus(timeline.element());
    await userEvent.click(badge);
    await expect.element(stash()).toBeInTheDocument();

    switch (closeVia) {
      case "close button":
        await userEvent.click(page.getByRole("button", { name: "Close stash" }));
        break;
      case "stash badge":
        await userEvent.click(badge);
        break;
      case "last deletion":
        await press("{Control>}{Backspace}{/Control}");
        await expect.element(stash()).toBeInTheDocument();
        await press("{Control>}{Backspace}{/Control}");
        break;
      case "outside text":
        await userEvent.click(page.getByRole("status"));
        break;
      case "outside input":
        await userEvent.click(search);
        break;
    }

    await expect.element(stash()).not.toBeInTheDocument();
    await expect.element(closeVia === "outside input" ? search : timeline).toHaveFocus();
  },
);

it("keeps the drawer open when an outside touch is canceled", async () => {
  await using _screen = await render(<Composer initialOpen={false} disabled />);
  await focus(page.getByRole("region", { name: "Message timeline" }).element());
  await userEvent.click(page.getByRole("button", { name: /Open stash/ }));

  const text = page.getByRole("status").element();
  const pointer = { bubbles: true, pointerId: 7, pointerType: "touch", isPrimary: true };
  await act(async () => {
    text.dispatchEvent(new PointerEvent("pointerdown", pointer));
  });
  await expect.element(stash()).toBeInTheDocument();
  await act(async () => {
    text.dispatchEvent(new PointerEvent("pointercancel", pointer));
    text.dispatchEvent(new PointerEvent("click", { ...pointer, detail: 1 }));
  });
  await expect.element(stash()).toBeInTheDocument();
});
