import { RegistryProvider } from "@effect/atom-react";
import { formatComposerModelMention } from "@t3tools/client-runtime/composer-model-mentions";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useRef, useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { Dialog, DialogPopup } from "../ui/dialog";
import { ComposerStashMenu, stashEntrySnippet } from "./ComposerStashMenu";
import { modelMentionKey, modelMentionKeysAtom } from "./ModelMentionChip";

function Composer({
  dialog = false,
  disabled = false,
  initialOpen = true,
  entryIds = ["first", "second"],
}: {
  dialog?: boolean;
  disabled?: boolean;
  initialOpen?: boolean;
  entryIds?: readonly string[];
}) {
  const composerFormRef = useRef<HTMLFormElement>(null);
  const [entries, setEntries] = useState(
    entryIds.map((id) => ({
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

it("moves the highlight to the next stashed prompt after keyboard deletion", async () => {
  await using _screen = await render(
    <Composer entryIds={["newest", "second", "old A", "old B", "old C"]} />,
  );
  await focus(editor().element());

  await press("{ArrowDown}{ArrowDown}{Control>}{Backspace}{/Control}");
  await expect.element(stash().getByText("newest prompt")).toBeVisible();
  await expect.element(stash().getByText("second prompt")).toBeVisible();
  await expect.element(stash().getByText("old A prompt")).not.toBeInTheDocument();
  await expect.element(stash().getByText("old B prompt")).toBeVisible();
  await expect.element(stash().getByText("old C prompt")).toBeVisible();

  await press("{Control>}{Backspace}{/Control}");
  await expect.element(stash().getByText("newest prompt")).toBeVisible();
  await expect.element(stash().getByText("second prompt")).toBeVisible();
  await expect.element(stash().getByText("old B prompt")).not.toBeInTheDocument();
  await expect.element(stash().getByText("old C prompt")).toBeVisible();
});

it("keeps the next row highlighted after deleting a middle row with its button or keyboard", async () => {
  await using _screen = await render(
    <Composer entryIds={["first", "middle button", "next", "middle keyboard", "last"]} />,
  );
  await focus(editor().element());

  await press("{ArrowDown}");
  await stash()
    .getByRole("listitem")
    .nth(1)
    .getByRole("button", { name: "Delete stashed prompt" })
    .click();
  await expect
    .element(stash().getByText("next prompt").element().closest<HTMLElement>("[data-stash-entry]")!)
    .toHaveAttribute("data-highlighted");

  await press("{ArrowDown}{Control>}{Backspace}{/Control}");
  await expect
    .element(stash().getByText("last prompt").element().closest<HTMLElement>("[data-stash-entry]")!)
    .toHaveAttribute("data-highlighted");
});

it("moves the highlight to the previous row after deleting the last stashed prompt", async () => {
  await using _screen = await render(<Composer entryIds={["first", "middle", "last"]} />);
  await focus(editor().element());

  await press("{ArrowDown}{ArrowDown}");
  await stash()
    .getByRole("listitem")
    .nth(2)
    .getByRole("button", { name: "Delete stashed prompt" })
    .click();
  await expect
    .element(
      stash().getByText("middle prompt").element().closest<HTMLElement>("[data-stash-entry]")!,
    )
    .toHaveAttribute("data-highlighted");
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
