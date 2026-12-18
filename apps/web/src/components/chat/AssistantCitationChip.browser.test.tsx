import { type AssistantCitation, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import {
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";
import { createRef, useState, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import type { ComposerFileAttachment } from "~/composerDraftStore";
import { fileContextReference } from "~/lib/composerContextRecords";
import { recordingFile } from "../files/voiceWaveform";
import { composerContextRecordsFromDraft } from "../composerContextPresentation";
import "~/index.css";
import { act, render, stubGlobal } from "../../../test/render";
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

describe("citation comment raw audio mode", () => {
  const RAW_AUDIO_KEY = "t3code:voice-raw-audio:v1";
  const composerActions = {
    environmentId: EnvironmentId.make("environment"),
    expandImage: () => {},
    expandVideo: () => {},
    openFile: () => {},
    openMention: () => {},
    openPullRequest: () => {},
  };

  const secondCitation: AssistantCitation = {
    ...citation,
    text: "second quote",
    start: 10,
    end: 22,
  };

  function RawAudioCitationHarness({
    activeThread,
    acceptsAudio,
    storedPrompts,
    storedFiles,
    editorRef,
    onSend,
  }: {
    activeThread: string;
    acceptsAudio: boolean;
    storedPrompts: Record<string, string>;
    storedFiles: Record<string, ComposerFileAttachment[]>;
    editorRef: React.RefObject<ComposerPromptEditorHandle | null>;
    onSend?: (snapshot: { prompt: string; files: ReadonlyArray<ComposerFileAttachment> }) => void;
  }) {
    const [prompts, setPrompts] = useState(storedPrompts);
    const [filesByThread, setFilesByThread] = useState(storedFiles);
    const updatePrompt = (key: string, nextPrompt: string) => {
      storedPrompts[key] = nextPrompt;
      setPrompts((current) => ({ ...current, [key]: nextPrompt }));
    };
    const setThreadFiles = (key: string, nextFiles: ComposerFileAttachment[]) => {
      storedFiles[key] = nextFiles;
      setFilesByThread((current) => ({ ...current, [key]: nextFiles }));
    };
    const stageForThread = (key: string, wav: Uint8Array<ArrayBuffer>): ComposerFileAttachment => {
      const file = recordingFile(wav);
      const attachment: ComposerFileAttachment = {
        type: "file",
        id: `rec-${(storedFiles[key]?.length ?? 0) + 1}-${file.name}`,
        name: file.name,
        mimeType: file.type,
        sizeBytes: file.size,
        file,
      };
      setThreadFiles(key, [...(storedFiles[key] ?? []), attachment]);
      return attachment;
    };
    const activeFiles = filesByThread[activeThread] ?? [];
    const contextRecords = composerContextRecordsFromDraft({
      terminalContexts: [],
      files: activeFiles,
    });
    return (
      <>
        <GlobalVoiceInputIndicator />
        <ComposerContextActionsContext value={composerActions}>
          <ComposerPromptEditorTiptap
            draftKey={activeThread}
            editorRef={editorRef}
            value={prompts[activeThread] ?? ""}
            cursor={0}
            contextRecords={contextRecords}
            skills={[]}
            disabled={false}
            placeholder=""
            onChange={(next, _cursor, _expanded, _adjacent, contextIds) => {
              updatePrompt(activeThread, next);
              const referenced = new Set(contextIds);
              const remaining = (storedFiles[activeThread] ?? []).filter((file) =>
                referenced.has(fileContextReference(file).contextId),
              );
              if (remaining.length !== (storedFiles[activeThread] ?? []).length) {
                setThreadFiles(activeThread, remaining);
              }
            }}
            onCitationSubmitAndSend={() => {
              onSend?.({
                prompt: storedPrompts[activeThread] ?? "",
                files: [...(storedFiles[activeThread] ?? [])],
              });
              return true;
            }}
            citationVoiceDraft={{
              label: "Thread A",
              acceptsAudio,
              stageAudio: async (wav) => stageForThread(activeThread, wav),
              stageStoredAudio: async (wav) => stageForThread(activeThread, wav),
              removeStoredAudio: (fileId) =>
                setThreadFiles(
                  activeThread,
                  (storedFiles[activeThread] ?? []).filter((file) => file.id !== fileId),
                ),
              readPrompt: () => storedPrompts[activeThread] ?? null,
              commitPrompt: (nextPrompt) => updatePrompt(activeThread, nextPrompt),
              open: () => {},
            }}
            onPaste={() => {}}
          />
        </ComposerContextActionsContext>
      </>
    );
  }

  async function startRawRecording() {
    const start = document.querySelector<HTMLButtonElement>('button[aria-label="Record audio"]');
    expect(start).not.toBeNull();
    await act(async () => start!.click());
    await vi.waitFor(() =>
      expect(document.querySelector('button[aria-label="Stop voice input"]')).not.toBeNull(),
    );
  }

  async function stopRawRecording() {
    const stop = document.querySelector<HTMLButtonElement>('button[aria-label="Stop voice input"]');
    expect(stop).not.toBeNull();
    await act(async () => stop!.click());
  }

  async function clickAction(prefix: string) {
    const button = [...document.querySelectorAll("button")].find((element) =>
      element.textContent?.trim().startsWith(prefix),
    );
    expect(button, `button starting with ${prefix}`).toBeDefined();
    await act(async () => button!.click());
  }

  it("stages WAV recordings inline beside citations, shows playback preview, and sends while recording", async () => {
    using source = setup();
    using _fetch = stubGlobal("fetch", async () => new Response(new Float32Array(1600).buffer));
    mocks.transcribeCalls = 0;
    chooseAudioDestination({
      kind: "environment",
      environmentId: EnvironmentId.make("environment"),
    });
    localStorage.setItem(RAW_AUDIO_KEY, "true");
    try {
      const firstToken = serializeAssistantCitation(citation);
      const storedPrompts: Record<string, string> = { "thread-raw": `${firstToken} ` };
      const storedFiles: Record<string, ComposerFileAttachment[]> = { "thread-raw": [] };
      const sent: Array<{ prompt: string; files: ReadonlyArray<ComposerFileAttachment> }> = [];
      const editorRef = createRef<ComposerPromptEditorHandle>();

      await using _screen = await render(
        <RawAudioCitationHarness
          activeThread="thread-raw"
          acceptsAudio
          storedPrompts={storedPrompts}
          storedFiles={storedFiles}
          editorRef={editorRef}
          onSend={(snapshot) => sent.push(snapshot)}
        />,
      );
      await act(async () =>
        editorRef.current?.requestCitationComment({
          previousValue: "",
          value: storedPrompts["thread-raw"]!,
          citationStart: 0,
          sourceAnchor: source.sourceAnchor,
          insertedSpaces: { before: false, after: true },
        }),
      );

      await startRawRecording();
      await stopRawRecording();

      await vi.waitFor(() => expect(storedFiles["thread-raw"]).toHaveLength(1));
      const firstFile = storedFiles["thread-raw"]![0]!;
      expect(firstFile.name).toMatch(/^recording-\d{13}\.wav$/);
      expect(firstFile.mimeType).toBe("audio/wav");
      expect(mocks.transcribeCalls).toBe(0);
      expect(storedPrompts["thread-raw"]).toBe(
        `${firstToken} [Voice](t3-context://v1/file/${fileContextReference(firstFile).contextId}) `,
      );
      expect(
        document.querySelector(
          '[data-citation-audio-attachments="true"] button[aria-label="Play recording"]',
        ),
      ).not.toBeNull();
      expect(
        document.querySelector(
          '[data-citation-audio-attachments="true"] button[aria-label="Discard recording"]',
        ),
      ).not.toBeNull();

      // Start a second recording and click Send directly while still recording.
      await startRawRecording();
      const sendButton = [...document.querySelectorAll("button")].find((button) =>
        button.textContent?.trim().startsWith("Send"),
      );
      expect(sendButton).toBeDefined();
      await act(async () => sendButton!.click());

      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(mocks.transcribeCalls).toBe(0);
      expect(sent[0]!.files).toHaveLength(2);
      const secondFile = sent[0]!.files[1]!;
      expect(sent[0]!.prompt).toBe(
        `${firstToken} [Voice](t3-context://v1/file/${fileContextReference(firstFile).contextId}) [Voice](t3-context://v1/file/${fileContextReference(secondFile).contextId}) `,
      );
    } finally {
      localStorage.removeItem(RAW_AUDIO_KEY);
    }
  });

  it("respects transcription mode and unsupported models without staging WAV files", async () => {
    using source = setup();
    using _fetch = stubGlobal("fetch", async () => new Response(new Float32Array(1600).buffer));
    chooseAudioDestination({
      kind: "environment",
      environmentId: EnvironmentId.make("environment"),
    });

    for (const scenario of [
      { rawAudioSetting: "false", acceptsAudio: true },
      { rawAudioSetting: "true", acceptsAudio: false },
    ]) {
      mocks.transcribeCalls = 0;
      localStorage.setItem(RAW_AUDIO_KEY, scenario.rawAudioSetting);
      try {
        const firstToken = serializeAssistantCitation(citation);
        const storedPrompts: Record<string, string> = { "thread-transcribe": `${firstToken} ` };
        const storedFiles: Record<string, ComposerFileAttachment[]> = { "thread-transcribe": [] };
        const editorRef = createRef<ComposerPromptEditorHandle>();

        await using _screen = await render(
          <RawAudioCitationHarness
            activeThread="thread-transcribe"
            acceptsAudio={scenario.acceptsAudio}
            storedPrompts={storedPrompts}
            storedFiles={storedFiles}
            editorRef={editorRef}
          />,
        );
        await act(async () =>
          editorRef.current?.requestCitationComment({
            previousValue: "",
            value: storedPrompts["thread-transcribe"]!,
            citationStart: 0,
            sourceAnchor: source.sourceAnchor,
            insertedSpaces: { before: false, after: true },
          }),
        );

        expect(document.querySelector('button[aria-label="Record audio"]')).toBeNull();
        const start = document.querySelector<HTMLButtonElement>(
          'button[aria-label="Start voice input"]',
        );
        expect(start).not.toBeNull();
        await act(async () => start!.click());
        await vi.waitFor(() =>
          expect(document.querySelector('button[aria-label="Stop voice input"]')).not.toBeNull(),
        );
        const stop = document.querySelector<HTMLButtonElement>(
          'button[aria-label="Stop voice input"]',
        )!;
        await act(async () => stop.click());

        await vi.waitFor(() => expect(textarea()?.value).toBe("dictated comment"));
        expect(mocks.transcribeCalls).toBe(1);
        expect(storedFiles["thread-transcribe"]).toEqual([]);
      } finally {
        localStorage.removeItem(RAW_AUDIO_KEY);
      }
    }
  });

  it("handles Escape, Cancel/Discard, and individual discard across new and existing citations", async () => {
    using source = setup();
    using _fetch = stubGlobal("fetch", async () => new Response(new Float32Array(1600).buffer));
    chooseAudioDestination({
      kind: "environment",
      environmentId: EnvironmentId.make("environment"),
    });
    localStorage.setItem(RAW_AUDIO_KEY, "true");
    try {
      const firstToken = serializeAssistantCitation(citation);
      const storedPrompts: Record<string, string> = { "thread-cancel": `Intro ${firstToken} ` };
      const storedFiles: Record<string, ComposerFileAttachment[]> = { "thread-cancel": [] };
      const editorRef = createRef<ComposerPromptEditorHandle>();

      await using _screen = await render(
        <RawAudioCitationHarness
          activeThread="thread-cancel"
          acceptsAudio
          storedPrompts={storedPrompts}
          storedFiles={storedFiles}
          editorRef={editorRef}
        />,
      );
      await act(async () =>
        editorRef.current?.requestCitationComment({
          previousValue: "Intro ",
          value: storedPrompts["thread-cancel"]!,
          citationStart: "Intro ".length,
          sourceAnchor: source.sourceAnchor,
          insertedSpaces: { before: false, after: true },
        }),
      );

      // Escape while recording aborts without closing the popover or staging any file.
      await startRawRecording();
      await act(async () => {
        textarea()!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      await vi.waitFor(() =>
        expect(document.querySelector('button[aria-label="Record audio"]')).not.toBeNull(),
      );
      expect(textarea()).not.toBeNull();
      expect(storedFiles["thread-cancel"]).toEqual([]);

      // Recording then Cancel -> Discard on a new citation removes both the citation and its WAV.
      await startRawRecording();
      await stopRawRecording();
      await vi.waitFor(() => expect(storedFiles["thread-cancel"]).toHaveLength(1));
      await clickButton("Cancel");
      await clickButton("Discard");
      expect(textarea()).toBeNull();
      expect(storedFiles["thread-cancel"]).toEqual([]);
      expect(storedPrompts["thread-cancel"]).toBe("Intro ");
    } finally {
      localStorage.removeItem(RAW_AUDIO_KEY);
    }
  });

  it("keeps multiple citations and out-of-order recordings paired, and preserves existing audio on Discard", async () => {
    using _source = setup();
    using _fetch = stubGlobal("fetch", async () => new Response(new Float32Array(1600).buffer));
    chooseAudioDestination({
      kind: "environment",
      environmentId: EnvironmentId.make("environment"),
    });
    localStorage.setItem(RAW_AUDIO_KEY, "true");
    try {
      const firstToken = serializeAssistantCitation(citation);
      const secondToken = serializeAssistantCitation(secondCitation);
      const storedPrompts: Record<string, string> = {
        "thread-multi": `${firstToken} ${secondToken} `,
      };
      const storedFiles: Record<string, ComposerFileAttachment[]> = { "thread-multi": [] };
      const editorRef = createRef<ComposerPromptEditorHandle>();

      await using _screen = await render(
        <RawAudioCitationHarness
          activeThread="thread-multi"
          acceptsAudio
          storedPrompts={storedPrompts}
          storedFiles={storedFiles}
          editorRef={editorRef}
        />,
      );

      const triggers = () => [
        ...document.querySelectorAll<HTMLButtonElement>(
          'button[data-citation-comment-trigger="true"]',
        ),
      ];
      // Record on citation 2 first.
      await act(async () => triggers()[1]!.click());
      await typeComment("note on second");
      await startRawRecording();
      await stopRawRecording();
      await vi.waitFor(() => expect(storedFiles["thread-multi"]).toHaveLength(1));
      const voice2 = storedFiles["thread-multi"]![0]!;
      await clickAction("Save");

      // Then open citation 1 and record two clips: one saved, then a discarded edit + chip delete.
      await act(async () => triggers()[0]!.click());
      await startRawRecording();
      await stopRawRecording();
      await vi.waitFor(() => expect(storedFiles["thread-multi"]).toHaveLength(2));
      const voice1 = storedFiles["thread-multi"]![1]!;
      await clickAction("Save");

      const secondWithComment = serializeAssistantCitation(
        withAssistantCitationComment(secondCitation, "note on second"),
      );
      expect(storedPrompts["thread-multi"]).toBe(
        `${firstToken} [Voice](t3-context://v1/file/${fileContextReference(voice1).contextId}) ${secondWithComment} [Voice](t3-context://v1/file/${fileContextReference(voice2).contextId}) `,
      );

      // Reopen citation 1, add a second clip, then Cancel -> Discard: only the new clip is removed.
      await act(async () => triggers()[0]!.click());
      await startRawRecording();
      await stopRawRecording();
      await vi.waitFor(() => expect(storedFiles["thread-multi"]).toHaveLength(3));
      const voice1b = storedFiles["thread-multi"]![2]!;
      expect(storedPrompts["thread-multi"]).toBe(
        `${firstToken} [Voice](t3-context://v1/file/${fileContextReference(voice1).contextId}) [Voice](t3-context://v1/file/${fileContextReference(voice1b).contextId}) ${secondWithComment} [Voice](t3-context://v1/file/${fileContextReference(voice2).contextId}) `,
      );
      await clickButton("Cancel");
      await clickButton("Discard");
      expect(storedFiles["thread-multi"]!.map((file) => file.id)).toEqual([voice2.id, voice1.id]);
      expect(storedPrompts["thread-multi"]).toBe(
        `${firstToken} [Voice](t3-context://v1/file/${fileContextReference(voice1).contextId}) ${secondWithComment} [Voice](t3-context://v1/file/${fileContextReference(voice2).contextId}) `,
      );

      // Reopen citation 1 and click the individual Discard recording (X) button.
      await act(async () => triggers()[0]!.click());
      const discardChip = document.querySelector<HTMLButtonElement>(
        '[data-citation-audio-attachments="true"] button[aria-label="Discard recording"]',
      );
      expect(discardChip).not.toBeNull();
      await act(async () => discardChip!.click());
      await vi.waitFor(() =>
        expect(storedFiles["thread-multi"]!.map((file) => file.id)).toEqual([voice2.id]),
      );
      expect(storedPrompts["thread-multi"]).toBe(
        `${firstToken} ${secondWithComment} [Voice](t3-context://v1/file/${fileContextReference(voice2).contextId}) `,
      );
    } finally {
      localStorage.removeItem(RAW_AUDIO_KEY);
    }
  });

  it("attaches a background raw citation recording to thread A after switching to thread B", async () => {
    using source = setup();
    using _fetch = stubGlobal("fetch", async () => new Response(new Float32Array(1600).buffer));
    chooseAudioDestination({
      kind: "environment",
      environmentId: EnvironmentId.make("environment"),
    });
    localStorage.setItem(RAW_AUDIO_KEY, "true");
    try {
      const firstToken = serializeAssistantCitation(citation);
      const storedPrompts: Record<string, string> = {
        "thread-a": `See ${firstToken} `,
        "thread-b": "Thread B draft",
      };
      const storedFiles: Record<string, ComposerFileAttachment[]> = {
        "thread-a": [],
        "thread-b": [],
      };
      const editorRef = createRef<ComposerPromptEditorHandle>();

      await using screen = await render(
        <RawAudioCitationHarness
          activeThread="thread-a"
          acceptsAudio
          storedPrompts={storedPrompts}
          storedFiles={storedFiles}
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
      await startRawRecording();

      await screen.rerender(
        <RawAudioCitationHarness
          activeThread="thread-b"
          acceptsAudio
          storedPrompts={storedPrompts}
          storedFiles={storedFiles}
          editorRef={editorRef}
        />,
      );
      expect(textarea()).toBeNull();
      await vi.waitFor(() => expect(document.body.textContent).toContain("Thread A"));

      const globalStop = document.querySelector<HTMLButtonElement>(
        'button[aria-label="Stop voice input"]',
      );
      expect(globalStop).not.toBeNull();
      await act(async () => globalStop!.click());

      await vi.waitFor(() => expect(storedFiles["thread-a"]).toHaveLength(1));
      const staged = storedFiles["thread-a"]![0]!;
      expect(storedPrompts["thread-a"]).toBe(
        `See ${firstToken} [Voice](t3-context://v1/file/${fileContextReference(staged).contextId}) `,
      );
      expect(storedPrompts["thread-b"]).toBe("Thread B draft");
      expect(storedFiles["thread-b"]).toEqual([]);
    } finally {
      localStorage.removeItem(RAW_AUDIO_KEY);
    }
  });
});
