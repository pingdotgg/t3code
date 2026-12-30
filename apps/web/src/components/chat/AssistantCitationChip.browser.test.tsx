import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useState, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import * as Option from "effect/Option";

import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
import { SharedTooltipProvider } from "../ui/shared-tooltip";

const mocks = vi.hoisted(() => ({
  observeSource: vi.fn(),
  dispose: vi.fn(),
}));
const environment = vi.hoisted(() => ({
  environmentId: "environment",
  serverConfig: {
    environment: { capabilities: {} },
  },
}));
const preparedConnection = vi.hoisted(() => ({
  environmentId: "environment",
  label: "environment",
}));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
  usePreparedConnection: ((environmentId: string | null) =>
    environmentId === preparedConnection.environmentId
      ? Option.some(preparedConnection)
      : Option.none()) as never,
}));
vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironment: ((environmentId: string | null) =>
    environmentId === environment.environmentId ? environment : null) as never,
}));
vi.mock(import("../../state/presentation"), async (importOriginal) => {
  const actual = await importOriginal();
  const { Atom } = await import("effect/reactivity");
  const envPresentation = Atom.make({
    entry: { target: { label: environment.environmentId } },
    serverConfig: environment.serverConfig,
  });
  const emptyPresentation = Atom.make(null);
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationAtom: ((environmentId: string) =>
        environmentId === environment.environmentId
          ? envPresentation
          : emptyPresentation) as typeof actual.environmentPresentations.presentationAtom,
    },
  };
});
vi.mock(import("./AssistantCitationSource"), async (importOriginal) => ({
  ...(await importOriginal()),
  observeAssistantCitationCommentSource: mocks.observeSource,
}));
vi.mock(import("@tanstack/react-router"), async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: () => vi.fn(),
  Link: (({ children }: { children: ReactNode }) => <a>{children}</a>) as never,
}));

import { AssistantCitationChip } from "./AssistantCitationChip";

const citation = {
  version: 1 as const,
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
  messageId: MessageId.make("source"),
  text: "hello",
  start: 0,
  end: 5,
  prefix: "",
  suffix: "",
};

// The mocked source observer is shared, so every test starts by resetting it.
function setup() {
  mocks.observeSource.mockReset().mockReturnValue(mocks.dispose);
  mocks.dispose.mockClear();
  const source = document.createElement("p");
  source.textContent = "hello";
  document.body.append(source);
  const range = document.createRange();
  range.selectNodeContents(source);
  const sourceAnchor = { source, range, viewport: document.body } as AssistantCitationSourceAnchor;
  return { sourceAnchor, [Symbol.dispose]: () => source.remove() };
}

function mount(
  sourceAnchor: AssistantCitationSourceAnchor | undefined,
  onSave: () => boolean,
  chipCitation: AssistantCitation = citation,
  onSaveAndSend?: () => boolean,
) {
  function Composer() {
    const [open, setOpen] = useState(true);
    return (
      <AssistantCitationChip
        citation={chipCitation}
        commentEditor={{
          open,
          sourceAnchor,
          onOpenChange: setOpen,
          onSave,
          ...(onSaveAndSend ? { onSaveAndSend } : {}),
        }}
      />
    );
  }
  return render(
    <SharedTooltipProvider>
      <Composer />
      <button type="button">Outside</button>
    </SharedTooltipProvider>,
  );
}

const textarea = () =>
  document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment on selected text"]');

async function typeComment(value: string) {
  const input = textarea()!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      input,
      value,
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function removeSource() {
  const { onUnavailable } = mocks.observeSource.mock.lastCall![0];
  await act(async () => onUnavailable());
}

async function clickButton(label: string) {
  const button = [...document.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === label,
  );
  expect(button, `button ${label}`).toBeDefined();
  await act(async () => button!.click());
}

async function pressKey(target: Element, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  await act(async () => {
    target.dispatchEvent(event);
  });
  return event;
}

const pressEscape = (target: Element, init?: KeyboardEventInit) => pressKey(target, "Escape", init);

describe("citation comment source disappearance", () => {
  it("keeps a draft open and unsaved when the cited row unmounts mid-typing", async () => {
    using source = setup();
    const onSave = vi.fn(() => true);
    await using _screen = await mount(source.sourceAnchor, onSave);
    await typeComment("if it's a good bug rep");
    await removeSource();

    expect(onSave).not.toHaveBeenCalled();
    expect(textarea()?.value).toBe("if it's a good bug rep");

    await typeComment("if it's a good bug report");
    await clickButton("Save");
    expect(onSave).toHaveBeenCalledExactlyOnceWith("if it's a good bug report");
  });
});

describe("citation comment Enter shortcuts", () => {
  it("does not save on Alt+Enter, Ctrl+Alt+Enter, or a held Enter", async () => {
    using source = setup();
    const onSave = vi.fn(() => false);
    const onSaveAndSend = vi.fn(() => false);
    await using _screen = await mount(source.sourceAnchor, onSave, citation, onSaveAndSend);
    await typeComment("draft");

    const press = (init: KeyboardEventInit) => pressKey(textarea()!, "Enter", init);
    await press({ altKey: true });
    await press({ altKey: true, ctrlKey: true });
    // Still prevented, so holding Enter does not add new lines to the comment.
    expect((await press({ repeat: true })).defaultPrevented).toBe(true);
    await press({ metaKey: true, repeat: true });
    expect(onSave).not.toHaveBeenCalled();
    expect(onSaveAndSend).not.toHaveBeenCalled();

    await press({});
    expect(onSave).toHaveBeenCalledExactlyOnceWith("draft");

    await press({ metaKey: true });
    expect(onSaveAndSend).toHaveBeenCalledExactlyOnceWith("draft");
  });
});

it("keeps the Save tooltip off the comment when the pointer it opened under moves slightly", async () => {
  using source = setup();
  const save = () => document.querySelector<HTMLButtonElement>("[data-citation-save]")!;
  {
    // Leaves the pointer where Save appears, as clicking Cite does.
    await using _placement = await mount(source.sourceAnchor, () => true);
    await userEvent.hover(save(), { position: { x: 20, y: 10 } });
  }
  await using _screen = await mount(source.sourceAnchor, () => true);
  {
    using _timers = fakeTimers();
    await userEvent.hover(save(), { position: { x: 22, y: 11 } });
    expect(save().matches(":hover")).toBe(true);
    await act(() => vi.advanceTimersByTime(1_000));
  }
  await typeComment("Please double check this part");

  // The popup slides into place, so its box is only right once that transition ends.
  await vi.waitFor(() => {
    const popup = document.querySelector('[data-slot="tooltip-popup"]');
    expect(popup).not.toBeNull();
    expect(popup!.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      textarea()!.getBoundingClientRect().bottom,
    );
  });
});

describe("citation comment discard confirmation", () => {
  it("asks before Escape or Cancel discards a typed comment, and ignores a held or modified Escape", async () => {
    using source = setup();
    const onSave = vi.fn(() => true);
    await using _screen = await mount(source.sourceAnchor, onSave);
    await pressEscape(textarea()!, { repeat: true });
    await pressEscape(textarea()!, { shiftKey: true });
    expect(textarea()).not.toBeNull();

    await typeComment("Check the second source");
    textarea()!.focus();
    textarea()!.setSelectionRange(2, 8);

    await pressEscape(textarea()!);
    expect(textarea()?.value).toBe("Check the second source");
    expect(document.activeElement?.textContent).toBe("Keep editing");

    await pressEscape(document.activeElement!, { repeat: true });
    expect(document.activeElement?.textContent).toBe("Keep editing");

    await pressEscape(document.activeElement!);
    expect(document.activeElement).toBe(textarea());
    expect([textarea()!.selectionStart, textarea()!.selectionEnd]).toEqual([2, 8]);

    await clickButton("Cancel");
    await clickButton("Keep editing");
    expect(document.activeElement).toBe(textarea());

    await clickButton("Cancel");
    await clickButton("Discard");
    expect(textarea()).toBeNull();
    expect(onSave).not.toHaveBeenCalled();
  });
});
