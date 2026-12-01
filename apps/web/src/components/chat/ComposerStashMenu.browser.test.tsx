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

it("lets Backspace repeat in an unrelated input after the last stashed prompt is deleted", async () => {
  await using _screen = await render(<Composer />);
  const textbox = editor().element();
  await focus(textbox);
  await press("{Control>}{Backspace}{/Control}");
  await press("{Control>}{Backspace>}");
  try {
    await expect.element(stash()).not.toBeInTheDocument();
    const search = page.getByRole("textbox", { name: "Search threads" }).element();
    await focus(search);
    const repeat = new KeyboardEvent("keydown", {
      key: "Backspace",
      ctrlKey: true,
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      search.dispatchEvent(repeat);
    });
    expect(repeat.defaultPrevented).toBe(false);
  } finally {
    await press("{/Backspace}{/Control}");
  }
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

it("leaves modified Enter in the composer alone while the stash is open", async () => {
  await using _screen = await render(<Composer />);
  const textarea = editor().element() as HTMLTextAreaElement;
  await focus(textarea);
  await expect.element(editor()).toHaveFocus();
  await act(async () => {
    textarea.setSelectionRange(textarea.textLength, textarea.textLength);
  });
  await press("{Shift>}{Enter}{/Shift}");

  await expect.element(editor()).toHaveValue("Unsent draft\n");
  await expect.element(stash().getByText("first prompt")).toBeVisible();
  await expect.element(stash().getByText("second prompt")).toBeVisible();
});

it("does not restore on Shift+Enter when a stash restore button is focused", async () => {
  await using _screen = await render(<Composer />);
  const restoreFirst = stash().getByRole("button", {
    name: "Restore stashed prompt: first prompt",
  });
  await focus(restoreFirst.element());
  await expect.element(restoreFirst).toHaveFocus();
  await press("{Shift>}{Enter}{/Shift}");

  await expect.element(editor()).toHaveValue("Unsent draft");
  await expect.element(stash().getByText("first prompt")).toBeVisible();
  await expect.element(stash().getByText("second prompt")).toBeVisible();
});

it("leaves Shift+Arrow selection in the composer alone while the stash is open", async () => {
  await using _screen = await render(<Composer />);
  const textarea = editor().element() as HTMLTextAreaElement;
  await focus(textarea);
  await act(async () => {
    textarea.setSelectionRange(0, 0);
  });
  const highlighted = () =>
    stash().element().querySelector("[data-highlighted]")?.getAttribute("data-stash-entry");
  expect(highlighted()).toBe("first");

  for (const key of ["ArrowDown", "ArrowUp"]) {
    const event = new KeyboardEvent("keydown", {
      key,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      textarea.dispatchEvent(event);
    });
    expect(event.defaultPrevented, key).toBe(false);
    expect(highlighted(), key).toBe("first");
  }

  await press("{ArrowDown}");
  expect(highlighted()).toBe("second");
});
