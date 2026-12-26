import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";
import { createRef, useState, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "../ComposerPromptEditorTiptap";
import { ComposerContextActionsContext } from "../composerContextActions";
import { chooseAudioDestination } from "../../speech/voiceConsent";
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
// Idle unless a test records; a recording's start is set relative to the mocked clock.
const speech = vi.hoisted(() => ({
  recording: false,
  recordingStartedAt: 0,
  cancel: (() => {}) as () => void,
}));
vi.mock(import("../../speech/useTextFieldSpeech"), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    TextFieldSpeechControls: (props) =>
      speech.recording ? <></> : <original.TextFieldSpeechControls {...props} />,
    useTextFieldSpeech: ((input: Parameters<typeof original.useTextFieldSpeech>[0]) => {
      const actual = original.useTextFieldSpeech(input);
      if (!speech.recording) return actual;
      const state = speech.recording
        ? ({ phase: "recording", error: null, errorAction: null } as const)
        : ({ phase: "idle", error: null, errorAction: null } as const);
      const recordingStartedAt = speech.recording ? speech.recordingStartedAt : null;
      return {
        state,
        recordingStartedAt,
        setup: { open: false },
        preparing: false,
        blocksSubmission: speech.recording,
        freezesEditor: speech.recording,
        submitAfterDictation: (submit: (text: string) => void) => submit(input.text),
        cancel: () => speech.cancel(),
        requestCancel: (alsoOnCancel?: () => void) =>
          cancelVoiceInputWithConfirmation({
            state,
            recordingStartedAt,
            cancel: () => {
              speech.cancel();
              alsoOnCancel?.();
            },
          }),
      };
    }) as never,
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

import { cancelVoiceInputWithConfirmation } from "../../speech/voiceCancelConfirmation";
import { AssistantCitationChip } from "./AssistantCitationChip";
import { VoiceCancelConfirmDialogHost } from "./VoiceCancelConfirmDialogHost";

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
    <SharedTooltipProvider>
      <Composer />
      <button type="button">Outside</button>
      <VoiceCancelConfirmDialogHost />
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
      expect(document.querySelector('button[aria-label="Stop voice input"]')).not.toBeNull(),
    );
  }

  async function stopDictation() {
    const finish = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Stop voice input"]',
    );
    expect(finish).not.toBeNull();
    await act(async () => finish!.click());
  }

  function CitationVoiceHarness({
    activeThread,
    hidden = false,
    storedPrompts,
    editorRef,
  }: {
    activeThread: string;
    hidden?: boolean;
    storedPrompts: Record<string, string>;
    editorRef: React.RefObject<ComposerPromptEditorHandle | null>;
  }) {
    const [prompts, setPrompts] = useState(storedPrompts);
    const updatePrompt = (key: string, nextPrompt: string) => {
      storedPrompts[key] = nextPrompt;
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

describe("citation comment long recordings", () => {
  const NOW = 1_800_000_000_000;
  const dialogShown = () => document.body.textContent?.includes("Discard this recording?");

  it("asks before Cancel throws a long recording away, and stays open to keep it", async () => {
    using source = setup();
    using _clock = vi.spyOn(Date, "now").mockReturnValue(NOW);
    const cancelRecording = vi.fn();
    Object.assign(speech, {
      recording: true,
      recordingStartedAt: NOW - 15_000,
      cancel: cancelRecording,
    });
    using _idle = { [Symbol.dispose]: () => Object.assign(speech, { recording: false }) };
    await using _screen = await mount(
      source.sourceAnchor,
      vi.fn(() => true),
    );

    await clickButton("Cancel");
    await expect.poll(dialogShown).toBe(true);
    const keep = [...document.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Keep recording",
    )!;
    const layer = (element: Element) => Number(getComputedStyle(element).zIndex) || 0;
    const zOf = (element: Element | null): number =>
      element ? Math.max(layer(element), zOf(element.parentElement)) : 0;
    expect(zOf(keep)).toBeGreaterThan(zOf(textarea()));

    await clickButton("Keep recording");
    await expect.poll(dialogShown).toBe(false);
    expect(textarea()).not.toBeNull();
    expect(cancelRecording).not.toHaveBeenCalled();

    await clickButton("Cancel");
    await expect.poll(dialogShown).toBe(true);
    await clickButton("Discard");
    expect(cancelRecording).toHaveBeenCalledOnce();
    await expect.poll(() => textarea()).toBeNull();
  });
});
