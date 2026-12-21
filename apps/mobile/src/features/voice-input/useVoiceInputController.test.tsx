import { act, useEffect, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  session: null as import("./voiceInputSession").VoiceInputSession | null,
}));

vi.mock("@react-navigation/native", () => ({
  useFocusEffect: (callback: () => void | (() => void)) => useEffect(callback, [callback]),
}));
// The fork's voice outbox pulls in the connection runtime; this test records without a voice server.
vi.mock("./voiceOutboxRuntime", () => ({
  voiceOutbox: { createHandoff: () => null },
  subscribeVoiceMarkerFills: () => () => {},
  voiceDraftLanguage: () => "en",
}));
vi.mock("./VoiceInputProvider", () => ({
  useGlobalVoiceInput: () => {
    const session = harness.session!;
    const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
    return { ...snapshot, isAvailable: true, isBusy: false, servers: new Map(), session };
  },
}));

import { useVoiceInputController } from "./useVoiceInputController";
import { VoiceInputSession } from "./voiceInputSession";

function Composer(props: {
  readonly hidden: boolean;
  readonly onStart?: (start: () => void) => void;
}) {
  const voice = useVoiceInputController({
    ownerKey: "thread-1",
    label: "Thread",
    href: "/threads/env/thread-1",
    readDraftMessage: () => "",
    selection: { start: 0, end: 0 },
    hidden: props.hidden,
    onChangeDraftMessage: () => {},
    onChangeSelection: () => {},
  });
  props.onStart?.(voice.start);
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
    session,
    render: (hidden: boolean, onStart?: (start: () => void) => void) =>
      act(() => root.render(<Composer hidden={hidden} onStart={onStart} />)),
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

// The pill outside the chat links back to it, and offers Send only where the voice service sends.
it("gives a dictation the way back to its chat, and no send without a voice service", async () => {
  using voice = setup();
  let start = () => {};
  voice.render(false, (next) => {
    start = next;
  });
  await act(async () => start());
  expect(voice.session.href).toBe("/threads/env/thread-1");
  expect(voice.session.canSend()).toBe(false);
});
