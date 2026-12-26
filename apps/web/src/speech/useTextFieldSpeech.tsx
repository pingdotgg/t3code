import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { useEffect, useRef, type ReactNode, type RefObject } from "react";

import {
  ComposerDictationLevel,
  ComposerDictationLevelPill,
  ComposerSpeechControls,
} from "~/components/chat/ComposerSpeechButton";
import { VoiceInputSetup } from "~/components/chat/VoiceInputSetup";
import { cn } from "~/lib/utils";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { useDictationShortcut } from "./useDictationShortcut";
import {
  useEnvironmentSpeechInput,
  type VoiceInputPersistentDraft,
} from "./useEnvironmentSpeechInput";

/** A recorder elsewhere that takes over this field's mic, for fields that cannot hold audio. */
export type AudioRecorderHandoff = {
  start(): Promise<void>;
  bindRecording(): { stop(): Promise<void>; cancel(): void };
};

/** Binds dictation to a plain textarea draft; the shortcut targets it only while it has focus. */
export function useTextFieldSpeech(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | null | undefined;
  readonly ownerKey: string;
  readonly label?: string | null | undefined;
  readonly persistentDraft?: VoiceInputPersistentDraft | undefined;
  readonly text: string;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly onTextChange: (text: string) => void;
  readonly disabled?: boolean | undefined;
  readonly audioHandoff?: AudioRecorderHandoff | undefined;
}) {
  const latest = useRef(input);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed field callbacks to the asynchronous recording controller
  useEffect(() => {
    latest.current = input;
  });
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const speech = useEnvironmentSpeechInput({
    environmentId: input.environmentId,
    projectId: input.projectId,
    ownerKey: input.ownerKey,
    label: input.label,
    persistentDraft: input.persistentDraft,
    disabled: input.disabled,
    offerSetup: false,
    readsActivity: false,
    readDraft: () => {
      const field = latest.current.textareaRef.current;
      const cursor = field?.selectionStart ?? latest.current.text.length;
      return {
        text: field?.value ?? latest.current.text,
        selection: { start: cursor, end: field?.selectionEnd ?? cursor },
      };
    },
    commitDraft: (text, selection) => {
      latest.current.onTextChange(text);
      window.requestAnimationFrame(() => {
        const field = latest.current.textareaRef.current;
        if (!field || !field.isConnected) return;
        field.focus({ preventScroll: true });
        field.setSelectionRange(selection.start, selection.end);
      });
    },
  });
  // A recording already under way here still belongs to this field.
  const handoff =
    speech.state.phase === "idle" || speech.state.phase === "error"
      ? input.audioHandoff
      : undefined;
  const controls = handoff
    ? {
        ...speech,
        available: true,
        rawAudio: true,
        start: handoff.start,
        bindRecording: handoff.bindRecording,
        prewarm: undefined,
      }
    : speech;
  const shortcutLabel = useDictationShortcut({
    keybindings,
    speech: controls,
    disabled: input.disabled ?? false,
    terminalOpen: false,
    modelPickerOpen: false,
    targetRef: input.textareaRef,
  });
  return { ...controls, ownerKey: input.ownerKey, shortcutLabel };
}

export type TextFieldSpeech = ReturnType<typeof useTextFieldSpeech>;

export function TextFieldSpeechControls({
  speech,
  disabled = false,
}: {
  speech: TextFieldSpeech;
  disabled?: boolean;
}) {
  return (
    <>
      {speech.available || speech.state.phase !== "idle" ? (
        <ComposerSpeechControls
          size="compact"
          state={speech.state}
          rawAudio={speech.rawAudio}
          shortcutLabel={speech.shortcutLabel}
          disabled={disabled}
          onStart={() => void speech.start()}
          onPrewarm={speech.prewarm}
          onStop={() => void speech.stop()}
          onCancel={speech.cancel}
          onSkipPostProcessing={speech.skipPostProcessing}
        />
      ) : null}
      <VoiceInputSetup
        environmentId={speech.transcriptionEnvironmentId}
        open={speech.setup.open}
        step={speech.setup.step}
        status={speech.status}
        model={speech.setup.model}
        language={speech.setup.language}
        downloading={speech.setup.downloading}
        error={speech.setup.error}
        onOpenChange={speech.setup.setOpen}
        onRetryCatalog={speech.setup.retryCatalog}
        onDownload={() => void speech.setup.download()}
        onCancelDownload={() => void speech.setup.cancelDownload()}
        onStartRecording={() => void speech.setup.startRecording()}
      />
    </>
  );
}

/**
 * Wraps a dictated textarea. From the start of a recording until its transcript lands, a row of
 * level bars stands in for an empty field, which keeps its place and height underneath. A field
 * that already had text stays readable. The compact citation popup puts its level next to Stop.
 */
export function TextFieldDictationCover({
  speech,
  inset = "field",
  children,
}: {
  speech: TextFieldSpeech | undefined;
  /** `field` lines the bars up with a Textarea's text; `flush` with a bare, unpadded textarea. */
  inset?: "field" | "flush";
  children: ReactNode;
}) {
  const phase = speech?.state.phase;
  const hadText = speech?.draftHadText === true;
  const covers =
    !hadText && (phase === "recording" || phase === "transcribing" || phase === "post-processing");
  const levelFloats =
    inset === "field" && hadText && (phase === "recording" || phase === "transcribing");
  return (
    <div
      className={cn(
        "relative",
        covers &&
          "[&_textarea]:text-transparent [&_textarea]:caret-transparent [&_textarea]:placeholder:text-transparent",
      )}
    >
      {children}
      {speech && covers ? (
        <div
          className={cn(
            "pointer-events-none absolute inset-0 flex items-center",
            inset === "field" ? "px-3" : "px-1",
          )}
        >
          <ComposerDictationLevel ownerKey={speech.ownerKey} live={phase === "recording"} />
        </div>
      ) : null}
      {speech && levelFloats ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-full z-20 mb-1 flex justify-center">
          <ComposerDictationLevelPill ownerKey={speech.ownerKey} live={phase === "recording"} />
        </div>
      ) : null}
    </div>
  );
}

/** Render-prop form for editors that only sometimes have an environment to dictate on. */
export function SpeechTextField({
  children,
  ...input
}: Parameters<typeof useTextFieldSpeech>[0] & {
  children: (speech: TextFieldSpeech) => ReactNode;
}) {
  return children(useTextFieldSpeech(input));
}
