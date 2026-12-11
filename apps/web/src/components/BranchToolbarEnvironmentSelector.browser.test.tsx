import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useImperativeHandle, useRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const mocks = vi.hoisted(() => ({
  setPinnedSpy: vi.fn<(input: { environmentId: EnvironmentId; pinned: boolean }) => void>(),
}));

vi.mock(import("~/state/server"), async (importOriginal) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await importOriginal<typeof import("~/state/server")>()),
    primaryServerKeybindingsAtom: Atom.make([
      {
        command: "thread.pin",
        shortcut: {
          key: "p",
          metaKey: false,
          ctrlKey: false,
          shiftKey: true,
          altKey: true,
          modKey: false,
        },
      },
    ]),
  } as never;
});

vi.mock(import("~/hooks/useEnvironmentPin"), async (importOriginal) => ({
  ...(await importOriginal()),
  useSetEnvironmentPinned: () => (environmentId, pinned) => {
    mocks.setPinnedSpy({ environmentId, pinned });
  },
}));

import "~/index.css";
import { render } from "../../test/render";
import { ComposerHandleContext } from "../composerHandleContext";
import type { EnvironmentOption } from "./BranchToolbar.logic";
import { BranchToolbarEnvironmentSelector } from "./BranchToolbarEnvironmentSelector";
import type { ChatComposerHandle } from "./chat/ChatComposer";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "./ComposerPromptEditorTiptap";

const PRIMARY = EnvironmentId.make("env-primary");
const STUDIO = EnvironmentId.make("env-studio");
const VPS = EnvironmentId.make("env-vps");

function SelectorHarness({
  onEnvironmentChange,
}: {
  onEnvironmentChange: (environmentId: EnvironmentId) => void;
}) {
  const [pinnedIds, setPinnedIds] = useState<ReadonlySet<EnvironmentId>>(() => new Set([VPS]));
  mocks.setPinnedSpy.mockImplementation(({ environmentId, pinned }) => {
    setPinnedIds((current) => {
      const next = new Set(current);
      if (pinned) next.add(environmentId);
      else next.delete(environmentId);
      return next;
    });
  });
  const base: readonly EnvironmentOption[] = [
    {
      environmentId: PRIMARY,
      projectId: ProjectId.make("project-primary"),
      label: "This machine",
      machine: "laptop",
      isPrimary: true,
    },
    {
      environmentId: STUDIO,
      projectId: ProjectId.make("project-studio"),
      label: "Studio",
      machine: "desktop",
      isPrimary: false,
    },
    {
      environmentId: VPS,
      projectId: ProjectId.make("project-vps"),
      label: "VPS",
      machine: "server",
      isPrimary: false,
    },
  ];
  const availableEnvironments = base
    .map((env) => ({ ...env, pinned: pinnedIds.has(env.environmentId) }))
    .toSorted((left, right) => {
      if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
      if (left.environmentId === PRIMARY) return -1;
      if (right.environmentId === PRIMARY) return 1;
      return left.label.localeCompare(right.label);
    });

  return (
    <BranchToolbarEnvironmentSelector
      envLocked={false}
      environmentId={PRIMARY}
      availableEnvironments={availableEnvironments}
      onEnvironmentChange={onEnvironmentChange}
    />
  );
}

it("pins from an open selector without selecting or jumping rows, then reorders on reopen", async () => {
  mocks.setPinnedSpy.mockReset();
  const onEnvironmentChange = vi.fn();

  await using screen = await render(
    <SelectorHarness onEnvironmentChange={onEnvironmentChange} />,
    // Router is not used by the standalone selector control.
    { router: false },
  );

  const trigger = screen.getByRole("combobox", { name: "Run on" });
  await trigger.click();

  const optionLabels = () =>
    page
      .getByRole("option")
      .elements()
      .map((element) => element.textContent?.trim());

  await expect.poll(optionLabels).toEqual(["VPS", "This machine", "Studio"]);
  expect(document.querySelectorAll('[data-slot="select-separator"]')).toHaveLength(1);

  const pinStudio = document.querySelector<HTMLButtonElement>('button[title^="Pin Studio"]');
  expect(pinStudio).not.toBeNull();
  await userEvent.click(pinStudio!);

  // Pinning must not select the row, close the popup, or jump rows while the menu stays open.
  expect(onEnvironmentChange).not.toHaveBeenCalled();
  expect(optionLabels()).toEqual(["VPS", "This machine", "Studio"]);

  await userEvent.keyboard("{Escape}");
  await trigger.click();

  await expect.poll(optionLabels).toEqual(["Studio", "VPS", "This machine"]);
  expect(document.querySelectorAll('[data-slot="select-separator"]')).toHaveLength(1);

  // Keyboard users can toggle pin on the highlighted row using the thread.pin shortcut.
  // Base UI focuses the highlighted row a moment after opening; keys sent before that only move focus.
  await expect.element(page.getByRole("option", { name: "This machine" })).toHaveFocus();
  await expect
    .element(page.getByRole("option", { name: "This machine" }))
    .toHaveAttribute("data-highlighted", "");
  await userEvent.keyboard("{ArrowUp}");
  await expect
    .element(page.getByRole("option", { name: "VPS" }))
    .toHaveAttribute("data-highlighted", "");
  await userEvent.keyboard("{Alt>}{Shift>}p{/Shift}{/Alt}");
  expect(mocks.setPinnedSpy).toHaveBeenLastCalledWith({ environmentId: VPS, pinned: false });
  expect(onEnvironmentChange).not.toHaveBeenCalled();
  await userEvent.keyboard("{Escape}");
  await trigger.click();
  await expect.poll(optionLabels).toEqual(["Studio", "This machine", "VPS"]);
});

function ComposerWithEnvironmentSelector() {
  const editor = useRef<ComposerPromptEditorHandle>(null);
  const composer = useRef<ChatComposerHandle>(null);
  const [draft, setDraft] = useState({ value: "hello world", cursor: 11 });
  useImperativeHandle(composer, () => {
    const handle: Pick<ChatComposerHandle, "focusAtEnd" | "pasteClipboardEvent"> = {
      focusAtEnd: () => editor.current?.focusAtEnd(),
      pasteClipboardEvent: (event, plainTextOnly = false) =>
        editor.current?.pasteClipboardEvent(event, { plainTextOnly, foldText: () => false }) ??
        false,
    };
    return handle as ChatComposerHandle;
  }, []);
  return (
    <ComposerHandleContext value={composer}>
      <ComposerPromptEditorTiptap
        editorRef={editor}
        value={draft.value}
        cursor={draft.cursor}
        richTextEnabled={false}
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder=""
        onChange={(value, cursor) => setDraft({ value, cursor })}
        onPaste={() => {}}
      />
      <button type="button" onClick={() => editor.current?.focusAt(5)}>
        Place caret
      </button>
      <output data-testid="draft">{draft.value}</output>
      <SelectorHarness onEnvironmentChange={() => {}} />
    </ComposerHandleContext>
  );
}

it.each([
  { shiftKey: false, expected: "hello [there](https://example.com/) world" },
  { shiftKey: true, expected: "hello there world" },
])(
  "pastes at the retained draft caret and closes the picker (Shift: $shiftKey)",
  async ({ shiftKey, expected }) => {
    await using screen = await render(<ComposerWithEnvironmentSelector />, { router: false });
    await screen.getByRole("button", { name: "Place caret" }).click();
    await screen.getByRole("combobox", { name: "Run on" }).click();
    const option = page.getByRole("option", { name: "This machine" });
    await expect.element(option).toHaveFocus();

    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", " there");
    clipboardData.setData("text/html", ' <a href="https://example.com/">there</a>');
    option.element().dispatchEvent(
      new KeyboardEvent("keydown", {
        key: shiftKey ? "V" : "v",
        code: "KeyV",
        ctrlKey: !/^Mac/i.test(navigator.platform),
        metaKey: /^Mac/i.test(navigator.platform),
        shiftKey,
        bubbles: true,
      }),
    );
    const event = new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true });
    document.activeElement!.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    await expect.element(option).not.toBeInTheDocument();
    expect(screen.getByTestId("draft").element().textContent).toBe(expected);
    expect(document.activeElement?.closest(".tiptap")).not.toBeNull();
  },
);
