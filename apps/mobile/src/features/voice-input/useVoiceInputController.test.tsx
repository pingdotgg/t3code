import { act, useEffect, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  session: null as import("./voiceInputSession").VoiceInputSession | null,
}));

vi.mock("@react-navigation/native", () => ({
  useFocusEffect: (callback: () => void | (() => void)) => useEffect(callback, [callback]),
}));
vi.mock("./VoiceInputProvider", () => ({
  useGlobalVoiceInput: () => {
    const session = harness.session!;
    const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
    return { ...snapshot, isAvailable: true, isBusy: false, session };
  },
}));

import { useVoiceInputController } from "./useVoiceInputController";
import { VoiceInputSession } from "./voiceInputSession";

function Composer(props: { readonly hidden: boolean }) {
  useVoiceInputController({
    ownerKey: "thread-1",
    label: "Thread",
    readDraftMessage: () => "",
    selection: { start: 0, end: 0 },
    hidden: props.hidden,
    onChangeDraftMessage: () => {},
    onChangeSelection: () => {},
  });
  return null;
}

function setup() {
  const session = new VoiceInputSession({
    recorder: {
      uri: "file:///voice.m4a",
      prepareToRecordAsync: async () => {},
      record: () => {},
      stop: async () => {},
    },
    getTranscriber: () => ({
      prepare: async () => ({ locale: "en-US", transcribe: async () => "" }),
    }),
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => {},
    releaseRecording: async () => {},
    deleteRecording: () => {},
    sampleRecording: () => null,
    publishAudioLevels: () => {},
    keepAwake: () => () => {},
  });
  harness.session = session;
  const root = createRoot(document.createElement("div"));
  return {
    isFocused: () => session.getSnapshot().focusedOwners.has("thread-1"),
    render: (hidden: boolean) => act(() => root.render(<Composer hidden={hidden} />)),
    [Symbol.dispose]: () => {
      act(() => root.unmount());
      session.dispose();
    },
  };
}

// GlobalVoiceInputControl hides its dictation pill while the recording owner is focused, so a
// composer that stays mounted under display: none (e.g. behind an agent question) must unfocus.
it("unfocuses a hidden composer so the global dictation controls can show", () => {
  using voice = setup();

  voice.render(false);
  expect(voice.isFocused()).toBe(true);

  voice.render(true);
  expect(voice.isFocused()).toBe(false);

  voice.render(false);
  expect(voice.isFocused()).toBe(true);
});

it("retries failed transcription at the composer's current selection instead of overwriting edited text", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const transcribe = vi
    .fn<() => Promise<string>>()
    .mockRejectedValueOnce(new Error("network failed"))
    .mockResolvedValueOnce("spoken words");
  const session = new VoiceInputSession({
    retryFailedRecording: true,
    recorder: {
      uri: "file:///voice.m4a",
      prepareToRecordAsync: async () => {},
      record: () => {},
      stop: async () => {},
    },
    getTranscriber: () => ({
      prepare: async () => ({ locale: "en-US", transcribe }),
    }),
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => {},
    releaseRecording: async () => {},
    deleteRecording: () => {},
    sampleRecording: () => null,
    publishAudioLevels: () => {},
    keepAwake: () => () => {},
  });
  harness.session = session;

  let draft = "hello world";
  const onChangeDraftMessage = vi.fn((next: string) => {
    draft = next;
  });
  const onChangeSelection = vi.fn();

  function EditableComposer(props: { readonly selection: { start: number; end: number } }) {
    const controller = useVoiceInputController({
      ownerKey: "thread-1",
      label: "Thread",
      readDraftMessage: () => draft,
      selection: props.selection,
      onChangeDraftMessage,
      onChangeSelection,
    });
    return (
      <>
        <button aria-label="start" onClick={controller.start} />
        <button aria-label="retry" onClick={controller.retry} />
      </>
    );
  }

  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => root.render(<EditableComposer selection={{ start: 0, end: 5 }} />));
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="start"]')!.click();
      await Promise.resolve();
    });
    await act(async () => {
      await session.controller.stop();
    });
    expect(session.getSnapshot().state.phase).toBe("error");

    // User edits the draft and moves the cursor to the end before retrying.
    draft = "goodbye everyone";
    act(() => root.render(<EditableComposer selection={{ start: 16, end: 16 }} />));
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="retry"]')!.click();
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(transcribe).toHaveBeenCalledTimes(2);
    expect(draft).toBe("goodbye everyone spoken words");
    expect(onChangeSelection).toHaveBeenCalledWith({ start: 29, end: 29 });
  } finally {
    act(() => root.unmount());
    session.dispose();
  }
});
