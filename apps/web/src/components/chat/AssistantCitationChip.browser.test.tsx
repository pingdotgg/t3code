import {
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  type AssistantCitation,
  EnvironmentId,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import {
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";
import { createRef, useState, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import "~/index.css";
import { act, render } from "../../../test/render";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "../ComposerPromptEditorTiptap";
import { ComposerContextActionsContext } from "../composerContextActions";
import { chooseAudioDestination, chooseTranscriptCleanup } from "../../speech/voiceConsent";
import { HiddenThreadContext } from "./backgroundThread";
import { GlobalVoiceInputIndicator } from "./GlobalVoiceInputIndicator";

const mocks = vi.hoisted(() => ({
  observeSource: vi.fn(),
  dispose: vi.fn(),
  transcribeCalls: 0,
  transcript: null as Promise<string> | null,
}));
const environment = vi.hoisted(() => ({
  environmentId: "environment",
  serverConfig: {
    environment: { capabilities: { voiceTranscription: true, cloudVoiceTranscription: false } },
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
vi.mock(import("../../speech/runEnvironmentSpeech"), () => ({
  runEnvironmentSpeech: Effect.runPromise as never,
}));
vi.mock(import("@t3tools/client-runtime/voice-input"), async (importOriginal) => ({
  ...(await importOriginal()),
  getEnvironmentSpeechStatus: (() =>
    Effect.succeed({
      supported: true,
      state: "ready",
      modelId: "test-model",
      model: "Test",
      size: 1,
      supportsStreaming: false,
      supportsTranslation: false,
      acceleration: "auto",
      benchmarkTier: "accelerated",
      modelUnloadTimeout: "min_15",
      gpuDevices: [],
    })) as never,
}));
vi.mock(import("../../speech/browserVoiceInput"), () => ({
  createAppleSpeechVoiceInputPlatform: vi.fn() as never,
  createBrowserVoiceInputPlatform: (() => ({
    recorder: {
      uri: "blob:recording",
      prepareToRecordAsync: async () => {},
      record() {},
      stop: async () => {},
    },
    transcriber: {
      prepare: async () => ({
        locale: "en",
        transcribe: async () => {
          mocks.transcribeCalls += 1;
          return mocks.transcript ?? "dictated comment";
        },
      }),
    },
    cancelRecording() {},
    deleteRecording() {},
  })) as never,
}));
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
  mocks.transcript = null;
  const source = document.createElement("p");
  source.textContent = "hello";
  document.body.append(source);
  const range = document.createRange();
  range.selectNodeContents(source);
  const sourceAnchor = { source, range, viewport: document.body } as AssistantCitationSourceAnchor;
  return { sourceAnchor, [Symbol.dispose]: () => source.remove() };
}

function useDictation() {
  chooseAudioDestination({ kind: "environment", environmentId: citation.environmentId });
  chooseTranscriptCleanup(false);
  mocks.transcribeCalls = 0;
  mocks.transcript = null;
}

function mount(
  sourceAnchor: AssistantCitationSourceAnchor | undefined,
  onSave: () => boolean,
  chipCitation: AssistantCitation = citation,
) {
  function Composer() {
    const [open, setOpen] = useState(true);
    return (
      <AssistantCitationChip
        citation={chipCitation}
        commentEditor={{ open, sourceAnchor, onOpenChange: setOpen, onSave }}
      />
    );
  }
  return render(
    <>
      <Composer />
      <button type="button">Outside</button>
    </>,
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

describe("citation comment source disappearance", () => {
  it("preserves an over-length draft at the composer until it can be shortened and saved", async () => {
    using source = setup();
    const onSave = vi.fn(() => true);
    await using _screen = await mount(source.sourceAnchor, onSave);
    const draft = "x".repeat(ASSISTANT_CITATION_MAX_COMMENT_LENGTH + 1);
    await typeComment(draft);
    await removeSource();

    expect(textarea()?.value).toBe(draft);
    expect(textarea()?.getAttribute("aria-invalid")).toBe("true");
    expect(onSave).not.toHaveBeenCalled();
    expect(mocks.dispose).toHaveBeenCalled();
    expect(mocks.observeSource).toHaveBeenCalledTimes(1);

    await typeComment("shortened comment");
    await clickButton("Save");
    expect(onSave).toHaveBeenCalledWith("shortened comment");
    expect(textarea()).toBeNull();
  });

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

  it("preserves a rejected save and allows a later retry", async () => {
    using source = setup();
    const onSave = vi.fn(() => false);
    await using _screen = await mount(source.sourceAnchor, onSave);
    await typeComment("keep this draft");
    await removeSource();
    await clickButton("Save");

    expect(onSave).toHaveBeenCalledWith("keep this draft");
    expect(textarea()?.value).toBe("keep this draft");
    onSave.mockReturnValue(true);
    await clickButton("Save");
    expect(onSave).toHaveBeenLastCalledWith("keep this draft");
    expect(textarea()).toBeNull();
  });
});

describe("citation comment caret", () => {
  it("opens a saved comment with the caret after its end, scrolled into view", async () => {
    using _source = setup();
    const comment = `${"line\n".repeat(40)}end`;
    await using _screen = await mount(
      undefined,
      vi.fn(() => true),
      { ...citation, comment },
    );
    await vi.waitFor(() => expect(document.activeElement).toBe(textarea()));
    const input = textarea()!;

    expect(input.scrollHeight).toBeGreaterThan(input.clientHeight);
    expect(input.scrollTop).toBe(input.scrollHeight - input.clientHeight);
    await userEvent.keyboard("!");
    expect(input.value).toBe(`${comment}!`);
  });

  it("saves with Tab then Enter after typing a comment", async () => {
    using _source = setup();
    const onSave = vi.fn(() => true);
    await using _screen = await mount(undefined, onSave);
    await vi.waitFor(() => expect(document.activeElement).toBe(textarea()));

    await userEvent.keyboard("agreed");
    await userEvent.keyboard("{Tab}");
    await userEvent.keyboard("{Enter}");

    expect(onSave).toHaveBeenCalledWith("agreed");
  });
});

describe("citation comment popup position", () => {
  it("opens at its anchor instead of sliding in from the window corner", async () => {
    using source = setup();
    await using _screen = await mount(
      source.sourceAnchor,
      vi.fn(() => true),
    );
    const positioner = () =>
      document.querySelector<HTMLElement>('[data-slot="popover-positioner"]');
    await vi.waitFor(() => expect(positioner()?.style.opacity).not.toBe("0"));

    const moves = positioner()!
      .getAnimations()
      .filter(
        (animation) =>
          animation instanceof CSSTransition &&
          ["transform", "top", "left"].includes(animation.transitionProperty),
      );
    expect(moves).toEqual([]);
  });

  it("stays on screen when the cited text ends in a code block's hidden overflow", async () => {
    using _source = setup();
    const message = document.createElement("div");
    message.className = "chat-markdown";
    message.style.width = "240px";
    const pre = document.createElement("pre");
    const code = document.createElement("code");
    // Highlighted code is split into token spans, so the range's last client rect
    // covers only the final token, wholly inside the hidden overflow.
    for (let index = 0; index < 40; index += 1) {
      const token = document.createElement("span");
      token.textContent = `token${index} `;
      code.append(token);
    }
    pre.append(code);
    message.append(pre);
    document.body.prepend(message);
    using _message = { [Symbol.dispose]: () => message.remove() };
    const range = document.createRange();
    range.selectNodeContents(code);
    const rects = range.getClientRects();
    expect(rects.item(rects.length - 1)!.left).toBeGreaterThan(window.innerWidth);
    const sourceAnchor = {
      source: message,
      range,
      viewport: document.body,
    } as AssistantCitationSourceAnchor;

    await using _screen = await mount(
      sourceAnchor,
      vi.fn(() => true),
    );
    const popup = () => document.querySelector<HTMLElement>('[data-slot="popover-popup"]');
    await vi.waitFor(() => expect(popup()?.getBoundingClientRect().width).toBeGreaterThan(0));
    // Typing scrolls ancestors to reveal the caret, which shifts the whole app
    // sideways when the box is off screen.
    await userEvent.keyboard("note");

    expect(textarea()?.value).toBe("note");
    expect(document.scrollingElement?.scrollLeft).toBe(0);
    expect(document.body.scrollLeft).toBe(0);
    const rect = popup()!.getBoundingClientRect();
    expect(rect.left).toBeGreaterThanOrEqual(0);
    expect(rect.right).toBeLessThanOrEqual(window.innerWidth);
  });
});

describe("citation comment dictation", () => {
  async function startDictation(onSave: () => boolean) {
    using _source = setup();
    useDictation();
    const screen = await mount(undefined, onSave);
    await page.getByRole("button", { name: "Start voice input" }).click();
    await expect.element(page.getByRole("button", { name: "Finish voice input" })).toBeVisible();
    return screen;
  }

  it("keeps the dictation when the box is clicked away while recording", async () => {
    const onSave = vi.fn(() => true);
    await using _screen = await startDictation(onSave);

    await page.getByRole("button", { name: "Outside" }).click();

    await vi.waitFor(() => expect(onSave).toHaveBeenCalledWith("dictated comment"));
  });

  it("keeps the dictation when the box is clicked away while transcribing", async () => {
    const onSave = vi.fn(() => true);
    await using _screen = await startDictation(onSave);
    let finish!: (text: string) => void;
    mocks.transcript = new Promise((resolve) => (finish = resolve));
    await page.getByRole("button", { name: "Finish voice input" }).click();
    await vi.waitFor(() => expect(mocks.transcribeCalls).toBe(1));

    await page.getByRole("button", { name: "Outside" }).click();
    finish("dictated comment");

    await vi.waitFor(() => expect(onSave).toHaveBeenCalledWith("dictated comment"));
  });
});

describe("citation comment Enter shortcuts", () => {
  it("does not save on Alt+Enter or Ctrl+Alt+Enter", async () => {
    using source = setup();
    const onSave = vi.fn(() => true);
    await using _screen = await mount(source.sourceAnchor, onSave);
    await typeComment("draft");

    const press = (init: KeyboardEventInit) =>
      act(async () => {
        textarea()!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }),
        );
      });
    await press({ altKey: true });
    await press({ altKey: true, ctrlKey: true });
    expect(onSave).not.toHaveBeenCalled();

    await press({});
    expect(onSave).toHaveBeenCalledExactlyOnceWith("draft");
  });
});
describe("citation comment voice persistence across thread switches", () => {
  const composerActions = {
    environmentId: EnvironmentId.make("environment"),
    expandImage: () => {},
    expandVideo: () => {},
    openFile: () => {},
    openMention: () => {},
    openPullRequest: () => {},
  };

  function deferTranscript() {
    let resolve = (_text: string) => {};
    const promise = new Promise<string>((next) => {
      resolve = next;
    });
    mocks.transcript = promise;
    return async (text: string) => {
      await act(async () => {
        resolve(text);
        await promise;
      });
    };
  }

  async function startDictation() {
    const start = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Start voice input"]',
    );
    expect(start).not.toBeNull();
    await act(async () => start!.click());
    await vi.waitFor(() =>
      expect(document.querySelector('button[aria-label="Finish voice input"]')).not.toBeNull(),
    );
  }

  async function stopDictation() {
    const finish = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Finish voice input"]',
    );
    expect(finish).not.toBeNull();
    await act(async () => finish!.click());
  }

  function CitationVoiceHarness({
    activeThread,
    hidden = false,
    storedPrompts,
    onWriteStoredPrompt,
    editorRef,
  }: {
    activeThread: string;
    hidden?: boolean;
    storedPrompts: Record<string, string>;
    onWriteStoredPrompt: (key: string, nextPrompt: string) => void;
    editorRef: React.RefObject<ComposerPromptEditorHandle | null>;
  }) {
    const [prompts, setPrompts] = useState(storedPrompts);
    const updatePrompt = (key: string, nextPrompt: string) => {
      onWriteStoredPrompt(key, nextPrompt);
      setPrompts((current) => ({ ...current, [key]: nextPrompt }));
    };
    return (
      <>
        <GlobalVoiceInputIndicator />
        <div role="dialog">
          <button type="button">Outside</button>
        </div>
        <HiddenThreadContext value={hidden}>
          <ComposerContextActionsContext value={composerActions}>
            <ComposerPromptEditorTiptap
              draftKey={activeThread}
              editorRef={editorRef}
              value={prompts[activeThread] ?? ""}
              cursor={0}
              contextRecords={new Map()}
              skills={[]}
              disabled={false}
              placeholder=""
              onChange={(next) => updatePrompt(activeThread, next)}
              onCitationDraftSave={(replacedValue, savedValue, savedDraftKey) => {
                if (storedPrompts[savedDraftKey] === replacedValue) {
                  updatePrompt(savedDraftKey, savedValue);
                }
              }}
              citationVoiceDraft={{
                label: "Thread A",
                readPrompt: () => storedPrompts[activeThread] ?? null,
                commitPrompt: (nextPrompt) => updatePrompt(activeThread, nextPrompt),
                open: () => {},
              }}
              onPaste={() => {}}
            />
          </ComposerContextActionsContext>
        </HiddenThreadContext>
      </>
    );
  }

  it("preserves an in-flight citation comment transcript on thread A after switching to thread B", async () => {
    using source = setup();
    chooseAudioDestination({
      kind: "environment",
      environmentId: EnvironmentId.make("environment"),
    });
    const finishTranscript = deferTranscript();
    const storedPrompts: Record<string, string> = {
      "thread-a": `See ${serializeAssistantCitation(citation)} `,
      "thread-b": "Thread B draft",
    };
    const editorRef = createRef<ComposerPromptEditorHandle>();

    await using screen = await render(
      <CitationVoiceHarness
        activeThread="thread-a"
        storedPrompts={storedPrompts}
        onWriteStoredPrompt={(key, value) => {
          storedPrompts[key] = value;
        }}
        editorRef={editorRef}
      />,
    );
    await act(async () =>
      editorRef.current?.requestCitationComment({
        previousValue: "See ",
        value: storedPrompts["thread-a"]!,
        citationStart: "See ".length,
        sourceAnchor: source.sourceAnchor,
        insertedSpaces: { before: false, after: true },
      }),
    );
    await typeComment("Prefix");
    await startDictation();
    await stopDictation();

    // Switch to thread B while transcription is still pending.
    await screen.rerender(
      <CitationVoiceHarness
        activeThread="thread-b"
        storedPrompts={storedPrompts}
        onWriteStoredPrompt={(key, value) => {
          storedPrompts[key] = value;
        }}
        editorRef={editorRef}
      />,
    );
    expect(textarea()).toBeNull();
    await vi.waitFor(() => expect(document.body.textContent).toContain("Thread A"));

    await finishTranscript("dictated comment");
    await vi.waitFor(() =>
      expect(storedPrompts["thread-a"]).toBe(
        `See ${serializeAssistantCitation(withAssistantCitationComment(citation, "Prefix dictated comment"))} `,
      ),
    );
    expect(storedPrompts["thread-b"]).toBe("Thread B draft");
  });

  it("saves typed text and keeps transcribing when a KeepAlive thread hides, while Cancel and Escape discard dictation", async () => {
    using source = setup();
    chooseAudioDestination({
      kind: "environment",
      environmentId: EnvironmentId.make("environment"),
    });
    const finishFirst = deferTranscript();
    const storedPrompts: Record<string, string> = {
      "thread-keepalive": `See ${serializeAssistantCitation(citation)} `,
    };
    const editorRef = createRef<ComposerPromptEditorHandle>();
    const expectedSaved = `See ${serializeAssistantCitation(withAssistantCitationComment(citation, "Prefix saved in background"))} `;

    await using screen = await render(
      <CitationVoiceHarness
        activeThread="thread-keepalive"
        hidden={false}
        storedPrompts={storedPrompts}
        onWriteStoredPrompt={(key, value) => {
          storedPrompts[key] = value;
        }}
        editorRef={editorRef}
      />,
    );
    await act(async () =>
      editorRef.current?.requestCitationComment({
        previousValue: "See ",
        value: storedPrompts["thread-keepalive"]!,
        citationStart: "See ".length,
        sourceAnchor: source.sourceAnchor,
        insertedSpaces: { before: false, after: true },
      }),
    );
    await typeComment("Prefix");
    await startDictation();
    await stopDictation();

    await screen.rerender(
      <CitationVoiceHarness
        activeThread="thread-keepalive"
        hidden
        storedPrompts={storedPrompts}
        onWriteStoredPrompt={(key, value) => {
          storedPrompts[key] = value;
        }}
        editorRef={editorRef}
      />,
    );
    expect(textarea()).toBeNull();
    await finishFirst("saved in background");
    await vi.waitFor(() => expect(storedPrompts["thread-keepalive"]).toBe(expectedSaved));

    // Clicking Cancel while transcribing cancels instead of committing in the background.
    const finishCancelled = deferTranscript();
    await screen.rerender(
      <CitationVoiceHarness
        activeThread="thread-keepalive"
        hidden={false}
        storedPrompts={storedPrompts}
        onWriteStoredPrompt={(key, value) => {
          storedPrompts[key] = value;
        }}
        editorRef={editorRef}
      />,
    );
    const editTrigger = document.querySelector<HTMLButtonElement>(
      'button[data-citation-comment-trigger="true"]',
    )!;
    await act(async () => editTrigger.click());
    expect(textarea()?.value).toBe("Prefix saved in background");
    await startDictation();
    await stopDictation();
    await clickButton("Cancel");
    expect(textarea()).toBeNull();
    await finishCancelled("must not be written");
    expect(storedPrompts["thread-keepalive"]).toBe(expectedSaved);

    // Pressing Escape on the popover after focus leaves the textarea also cancels dictation.
    const finishEscaped = deferTranscript();
    await act(async () => editTrigger.click());
    await startDictation();
    const outsideButton = [...document.querySelectorAll("button")].find(
      (element) => element.textContent?.trim() === "Outside",
    )!;
    await act(async () => {
      outsideButton.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      outsideButton.focus();
    });
    await act(async () => {
      outsideButton.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(textarea()).toBeNull();
    await finishEscaped("must not be written after escape");
    expect(storedPrompts["thread-keepalive"]).toBe(expectedSaved);
  });
});

describe("citation comment discard confirmation", () => {
  const pressEscape = (target: Element) =>
    act(async () => {
      target.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });

  it("asks before Escape or Cancel discards a typed comment", async () => {
    using source = setup();
    const onSave = vi.fn(() => true);
    await using _screen = await mount(source.sourceAnchor, onSave);
    await typeComment("Check the second source");
    textarea()!.focus();
    textarea()!.setSelectionRange(2, 8);

    await pressEscape(textarea()!);
    expect(textarea()?.value).toBe("Check the second source");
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
