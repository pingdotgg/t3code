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
    <div
      onKeyDown={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key === "s") {
          event.preventDefault();
          setOpen(true);
        }
      }}
    >
      <div tabIndex={-1} role="region" aria-label="Message timeline">
        <button type="button">Fork from this response</button>
      </div>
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
    </div>
  );
}

const editor = () => page.getByRole("textbox", { name: "Message" });
const stash = () => page.getByRole("list", { name: "Stashed prompts" });
const press = (keys: string) => userEvent.keyboard(keys);
const focus = (element: Element) => act(async () => (element as HTMLElement).focus());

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

it("ignores Shift and Alt on Mod+Backspace while still deleting on plain Mod+Backspace", async () => {
  await using _screen = await render(<Composer />);
  await focus(editor().element());

  for (const chord of [
    "{Control>}{Shift>}{Backspace}{/Shift}{/Control}",
    "{Meta>}{Alt>}{Backspace}{/Alt}{/Meta}",
  ]) {
    await press(chord);
    await expect.element(stash().getByText("first prompt")).toBeVisible();
    await expect.element(stash().getByText("second prompt")).toBeVisible();
  }

  await press("{Control>}{Backspace}{/Control}");
  await expect.element(stash().getByText("first prompt")).not.toBeInTheDocument();
  await expect.element(stash().getByText("second prompt")).toBeVisible();

  await press("{Meta>}{Backspace}{/Meta}");
  await expect.element(stash()).not.toBeInTheDocument();
});

it("keeps a Myanmar vowel sign with its letter when shortening a long prompt preview", async () => {
  // Segmenter starts a new grapheme at the vowel sign \u102c, so a cut there strands its letter.
  await using _screen = await render(
    <ComposerStashMenu
      composerFormRef={{ current: null }}
      entries={[
        {
          id: "long",
          createdAt: "2026-10-01T00:00:00.000Z",
          prompt: `${"a".repeat(88)} \u1000\u102c then deploy`,
          attachments: [],
          droppedImageNames: [],
        },
      ]}
      stashShortcutLabel="Ctrl+S"
      onRestore={() => {}}
      onDelete={() => {}}
      onClose={() => {}}
    />,
  );

  await expect.element(stash()).toBeInTheDocument();
  expect(document.querySelector('[data-stash-restore="long"]')?.textContent).toBe(
    `${"a".repeat(88)}…`,
  );
});
