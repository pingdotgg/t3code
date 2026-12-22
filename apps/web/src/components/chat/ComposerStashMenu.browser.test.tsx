import { RegistryProvider } from "@effect/atom-react";
import { formatComposerModelMention } from "@t3tools/client-runtime/composer-model-mentions";
import { EnvironmentId } from "@t3tools/contracts";
import { useRef, useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { Dialog, DialogPopup } from "../ui/dialog";
import { ComposerStashMenu, stashEntrySnippet } from "./ComposerStashMenu";
import { modelMentionKey, modelMentionKeysAtom } from "./ModelMentionChip";

function Composer({
  dialog = false,
  initialOpen = true,
}: {
  dialog?: boolean;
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
      <form ref={composerFormRef}>
        <textarea
          aria-label="Message"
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

it("keeps a held Enter from changing the prompt it restored", async () => {
  await using _screen = await render(<Composer />);
  await focus(editor().element());
  await expect.element(stash()).toBeInTheDocument();

  await press("{Enter>3/}");
  await expect.element(stash()).not.toBeInTheDocument();
  await expect.element(editor()).toHaveValue("first prompt");
  await press("{Enter}");
  await expect.element(editor()).toHaveValue("first prompt\n");
});

it("keeps a stashed Arabic prompt right-to-left when it holds a tilde-fenced code block", () => {
  const snippet = stashEntrySnippet({
    id: "arabic",
    createdAt: "2026-10-01T00:00:00.000Z",
    prompt:
      "تحقق:\n~~~\nconst total = items.map(x => x.price).filter(Boolean);\nconsole.log(total)\n~~~\nهل يعمل؟",
    attachments: [],
    droppedImageNames: [],
  });
  expect(snippet.text).toMatch(/^تحقق: ~~~ const total/);
  expect(snippet.direction).toBe("rtl");
});

it("shows a listed model mention in a stashed prompt as its slug and leaves other text alone", async () => {
  const environmentId = EnvironmentId.make("stash-models");
  await using _screen = await render(
    <RegistryProvider
      initialValues={[
        [
          modelMentionKeysAtom(environmentId),
          new Set([
            modelMentionKey("codex", "gpt-6.1"),
            modelMentionKey("opencode", "anthropic/opus"),
          ]),
        ],
      ]}
    >
      <ComposerStashMenu
        environmentId={environmentId}
        composerFormRef={{ current: null }}
        entries={[
          {
            id: "models",
            createdAt: "2026-10-01T00:00:00.000Z",
            prompt: `Compare ${formatComposerModelMention("codex", "gpt-6.1")} with (${formatComposerModelMention("opencode", "anthropic/opus")}). on data model:a/b`,
            attachments: [],
            droppedImageNames: [],
          },
        ]}
        stashShortcutLabel={null}
        onRestore={() => {}}
        onDelete={() => {}}
        onClose={() => {}}
      />
    </RegistryProvider>,
  );
  await expect
    .element(stash().getByRole("button", { name: /Compare/ }))
    .toHaveTextContent("Compare gpt-6.1 with (anthropic/opus). on data model:a/b");
});
