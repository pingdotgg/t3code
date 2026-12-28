import { useAtomValue } from "@effect/atom-react";
import { botFailure } from "@t3tools/client-runtime/state/bots";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { Bot } from "@t3tools/contracts/bots";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { type ReactNode, useRef, useState } from "react";

import { composerSubmissionIntentForKey } from "~/composer-logic";
import { useClientSettings } from "~/hooks/useSettings";
import { useHasSoftwareKeyboard, useSoftwareKeyboardOpen } from "~/hooks/useSoftwareKeyboardOpen";
import { cn } from "~/lib/utils";
import { useDictationShortcut } from "~/speech/useDictationShortcut";
import { useEnvironmentSpeechInput } from "~/speech/useEnvironmentSpeechInput";
import { botsEnvironment } from "~/state/bots";
import { useProject } from "~/state/entities";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import type { ComposerDraftContextRecords } from "../composerContextPresentation";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "../ComposerPromptEditorTiptap";
import { ComposerPrimaryActions } from "../chat/ComposerPrimaryActions";
import { ComposerSpeechControls, ComposerSpeechNotice } from "../chat/ComposerSpeechButton";
import { ComposerSurface, composerMainSurfaceClassName } from "../chat/ComposerSurface";
import { BotWelcome } from "./BotWelcome";
import {
  botComposerDraftKey,
  readBotComposerDraft,
  useBotComposerDrafts,
} from "./botComposerDrafts";
import type { BotSpriteState } from "./botPresentation";
import { VoiceInputSetup } from "../chat/VoiceInputSetup";

const EMPTY_CONTEXT_RECORDS: ComposerDraftContextRecords = new Map();
const EMPTY_SKILLS: ReadonlyArray<never> = [];

/**
 * Initial message composer for a bot before its thread exists. Uses the exact same surface,
 * Tiptap editor, submit-key rules, voice dictation, and Send button as T3 Code's ChatComposer,
 * minus the model switcher.
 */
export function BotComposer({
  environmentId,
  bot,
  canOperate,
  onStartedThread,
  botState,
  onResumeLatest,
  composerBanner,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly canOperate: boolean;
  readonly botState: BotSpriteState;
  readonly onResumeLatest?: (() => void) | undefined;
  readonly onStartedThread: (threadId: ThreadId) => void;
  /** Rises out of the prompt input, as in a bot's chat. */
  readonly composerBanner?: ReactNode;
}) {
  const gt = useGT();
  const editorRef = useRef<ComposerPromptEditorHandle | null>(null);
  const project = useProject({ environmentId, projectId: bot.projectId });
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const richTextEnabled = useClientSettings((settings) => settings.composerRichTextEnabled);
  const sendShortcut = useClientSettings((settings) => settings.sendShortcut);
  const isSoftwareKeyboardOpen = useSoftwareKeyboardOpen();
  const hasSoftwareKeyboard = useHasSoftwareKeyboard();
  const sendMessage = useAtomCommand(botsEnvironment.message, {
    label: "message bot",
    reportFailure: false,
  });

  const value = useBotComposerDrafts(
    (state) => state.byBot[botComposerDraftKey(environmentId, bot.id)] ?? "",
  );
  const setStoredDraft = useBotComposerDrafts((state) => state.setDraft);
  const [cursor, setCursor] = useState(() => value.length);
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const cursorRef = useRef(value.length);

  const disabled = !canOperate || !bot.enabled;

  const updateDraft = (nextText: string, nextCursor: number) => {
    cursorRef.current = nextCursor;
    setStoredDraft(environmentId, bot.id, nextText);
    setCursor(nextCursor);
  };

  const speechInput = useEnvironmentSpeechInput({
    environmentId,
    projectId: bot.projectId,
    projectName: project?.title ?? null,
    ownerKey: `bot:${environmentId}:${bot.id}`,
    disabled: disabled || sending,
    label: bot.name,
    presented: true,
    readDraft: () => ({
      text: readBotComposerDraft(environmentId, bot.id),
      selection: editorRef.current?.readSelectionRange() ?? {
        start: cursorRef.current,
        end: cursorRef.current,
      },
    }),
    commitDraft: (nextText, selection) => {
      updateDraft(nextText, selection.end);
      editorRef.current?.focusAt(selection.end);
    },
  });

  const dictationShortcutLabel = useDictationShortcut({
    keybindings,
    speech: speechInput,
    disabled: disabled || sending,
    terminalOpen: false,
    modelPickerOpen: false,
  });

  const voiceInputActive =
    speechInput.state.phase === "recording" || speechInput.state.phase === "transcribing";
  const dictationTakesFooter = speechInput.state.phase !== "idle";

  const sendDisabledReason = !canOperate
    ? gt`You do not have permission to message this bot.`
    : !bot.enabled
      ? gt`Enable this bot to send a message.`
      : null;

  const submit = async () => {
    const trimmed = readBotComposerDraft(environmentId, bot.id).trim();
    if (trimmed === "" || sending || disabled) return;
    setFailure(null);
    setSending(true);
    const result = await sendMessage({
      environmentId,
      input: { botId: bot.id, text: trimmed },
    });
    setSending(false);
    if (result._tag !== "Success") {
      setFailure(botFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);
      return;
    }
    updateDraft("", 0);
    onStartedThread(result.value.threadId);
  };

  const handleSubmit = () => {
    if (voiceInputActive) {
      void speechInput.stop().then(() => void submit());
      return;
    }
    void submit();
  };

  const handleCommandKeyDown = (key: string, event: KeyboardEvent): boolean => {
    if (key !== "Enter") return false;
    const intent = composerSubmissionIntentForKey({
      event,
      keybindings,
      context: {
        terminalFocus: false,
        terminalOpen: false,
        modelPickerOpen: false,
        draftThreadRoute: false,
      },
      isSoftwareKeyboardOpen,
      hasSoftwareKeyboard,
      isDraftThread: false,
      isRunning: false,
      sendShortcut,
      prompt: readBotComposerDraft(environmentId, bot.id),
    });
    if (intent === null) return false;
    event.preventDefault();
    handleSubmit();
    return true;
  };

  return (
    <>
      <BotWelcome
        environmentId={environmentId}
        bot={bot}
        botState={botState}
        onResumeLatest={onResumeLatest}
        canSuggest={!disabled && !sending && !speechInput.freezesEditor && value === ""}
        onSuggest={(prompt) => {
          updateDraft(prompt, prompt.length);
          editorRef.current?.focusAt(prompt.length);
        }}
      />
      <div className="mx-auto w-full max-w-(--chat-content-max-width) px-3 pb-4 sm:px-5 sm:pb-6">
        {failure ? (
          <p role="alert" className="mb-2 px-1 text-xs text-destructive">
            {failure}
          </p>
        ) : null}
        <ComposerSurface.Shell>
          <ComposerSurface.Host>
            {composerBanner}
            <form
              onSubmit={(event) => {
                event.preventDefault();
                handleSubmit();
              }}
              className="relative z-10"
            >
              <div className={composerMainSurfaceClassName()}>
                <div className="relative px-3 pt-2.5 pb-1.5 sm:px-3.5 sm:pt-3">
                  <ComposerPromptEditorTiptap
                    draftKey={`bot:${environmentId}:${bot.id}`}
                    editorRef={editorRef}
                    ariaLabel={gt`Message ${{ name: bot.name }}`}
                    richTextEnabled={richTextEnabled}
                    value={value}
                    cursor={cursor}
                    contextRecords={EMPTY_CONTEXT_RECORDS}
                    skills={EMPTY_SKILLS}
                    disabled={disabled || sending || speechInput.freezesEditor}
                    placeholder={gt`Message ${{ name: bot.name }}…`}
                    onChange={updateDraft}
                    onCommandKeyDown={handleCommandKeyDown}
                    onPaste={() => {}}
                  />
                </div>

                {speechInput.preview ? (
                  <div
                    aria-label={gt`Live transcription`}
                    className="mx-3 mb-3 flex max-h-32 flex-col-reverse overflow-y-auto rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-sm leading-relaxed break-words whitespace-pre-wrap sm:mx-4"
                  >
                    <div>
                      <span>{speechInput.preview.committed}</span>
                      <span className="text-muted-foreground">{speechInput.preview.tentative}</span>
                    </div>
                  </div>
                ) : null}

                <div
                  data-chat-composer-footer="true"
                  className="flex min-w-0 flex-nowrap items-center justify-end gap-2 overflow-visible px-2 pb-2"
                >
                  <div
                    className={cn(
                      "flex min-w-0 flex-1 flex-nowrap items-center justify-end gap-2",
                      dictationTakesFooter && "w-full",
                    )}
                  >
                    <ComposerPrimaryActions
                      compact={false}
                      canOperateThread={canOperate && bot.enabled}
                      pendingAction={null}
                      isRunning={false}
                      canInterrupt={false}
                      voiceInputActive={voiceInputActive}
                      isSendBusy={sending}
                      sendDisabledReason={sendDisabledReason}
                      isEnvironmentUnavailable={false}
                      isPreparingWorktree={false}
                      hasSendableContent={value.trim() !== "" || voiceInputActive}
                      onSubmitMessage={(event) => {
                        event.preventDefault();
                        handleSubmit();
                      }}
                      onPreviousPendingQuestion={() => {}}
                      onInterrupt={() => {}}
                      hideCompactToggle={dictationTakesFooter}
                    >
                      <ComposerSpeechNotice
                        state={speechInput.state}
                        download={null}
                        disabled={disabled || sending}
                        onStart={() => void speechInput.start()}
                        onCancel={() => speechInput.cancel()}
                        onCancelDownload={() => void speechInput.setup.cancelDownload()}
                        onSkipPostProcessing={() => speechInput.skipPostProcessing()}
                      />
                      {speechInput.available ? (
                        <ComposerSpeechControls
                          floatingStatus
                          state={speechInput.state}
                          shortcutLabel={dictationShortcutLabel}
                          disabled={disabled || sending}
                          onStart={() => void speechInput.start()}
                          onStop={() => void speechInput.stop()}
                          onCancel={() => speechInput.cancel()}
                          onSkipPostProcessing={() => speechInput.skipPostProcessing()}
                        />
                      ) : null}
                      <VoiceInputSetup
                        environmentId={speechInput.transcriptionEnvironmentId}
                        open={speechInput.setup.open}
                        step={speechInput.setup.step}
                        status={speechInput.status}
                        model={speechInput.setup.model}
                        language={speechInput.setup.language}
                        downloading={speechInput.setup.downloading}
                        error={speechInput.setup.error}
                        onOpenChange={speechInput.setup.setOpen}
                        onRetryCatalog={speechInput.setup.retryCatalog}
                        onDownload={() => void speechInput.setup.download()}
                        onCancelDownload={() => void speechInput.setup.cancelDownload()}
                        onStartRecording={() => void speechInput.setup.startRecording()}
                      />
                    </ComposerPrimaryActions>
                  </div>
                </div>
              </div>
            </form>
          </ComposerSurface.Host>
        </ComposerSurface.Shell>
      </div>
    </>
  );
}
