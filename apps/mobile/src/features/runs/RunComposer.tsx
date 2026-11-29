import { DEFAULT_RUN_RECIPIENT } from "@t3tools/client-runtime/runs/presentation";
import type { PluginRunMessage, PluginRunRole } from "@t3tools/contracts";
import { useGT, useLocale } from "gt-react-native";
import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
} from "react";
import { Platform, ScrollView, View } from "react-native";

import {
  ComposerEditor,
  type ComposerEditorHandle,
  type ComposerEditorSelection,
} from "../../components/ComposerEditor";
import {
  ComposerSurface,
  useComposerChrome,
  useComposerTextStyle,
} from "../../components/ComposerSurface";
import { ComposerActionButton, ComposerToolbarRow } from "../../components/ComposerToolbar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { useComposerTextRole } from "../settings/appearance/useScaledTextRole";
import {
  ComposerDictationCancelAction,
  ComposerDictationDraftContent,
  ComposerDictationError,
  ComposerDictationPrimaryAction,
  ComposerDictationStartAction,
  ComposerDictationStatus,
  ComposerDictationToolbar,
} from "../voice-input/ComposerDictationControl";
import { useVoiceInputController } from "../voice-input/useVoiceInputController";
import { resolveVoiceComposerPresentation } from "../voice-input/voiceInputPresentation";
import { RunMessageRow } from "./RunMessageRow";
import {
  runComposerView,
  runOutboxMessages,
  type RunComposerBlock,
  type RunComposerHint,
} from "./runComposer.logic";

export interface RunComposerProps {
  readonly to: PluginRunRole;
  readonly onChangeTo: (to: PluginRunRole) => void;
  readonly text: string;
  readonly onChangeText: (text: string) => void;
  readonly block: RunComposerBlock | null;
  readonly rateLimitedUntil: string | null;
  readonly sending: boolean;
  readonly onSend: () => void;
  readonly outbox: ReadonlyArray<PluginRunMessage>;
  readonly onRetry: (message: PluginRunMessage) => void;
  readonly onCancel: (message: PluginRunMessage) => void;
}

function useRunComposerHint(hint: RunComposerHint): string {
  const gt = useGT();
  const locale = useLocale();
  switch (hint.kind) {
    case "blocked":
      switch (hint.block) {
        case "offline":
          return gt("Sending resumes when it reconnects");
        case "steering-unavailable":
          return gt("Messaging isn't available on this environment");
        case "no-permission":
          return gt("You can't send messages on this environment");
        case "run-closed":
          return gt("This run is closed");
      }
    case "refused":
      switch (hint.refusal) {
        case "slash-command":
        case "bang-command":
          return gt("Commands can't be typed into a running session. Say it in words.");
        case "too-long":
          return gt("This message is too long to send");
        case "too-many-attachments":
          return gt("There are too many attachments to send");
        case "attachment-too-large":
          return gt("An attachment is too large to send");
        case "empty":
          return gt("Write a message to send it");
      }
    case "flattened":
      return gt("Sent as one line");
    case "as-file":
      return gt("Sent as a file the session reads");
    case "bypasses-supervisor":
      return gt("Goes around the supervisor");
    case "queues-until": {
      const at = new Date(hint.at);
      if (!Number.isFinite(at.getTime())) return gt("Waits until the session accepts it");
      const time = at.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
      return gt("Queues until {time}", { time });
    }
    case "reads-at-check-in":
      return gt("Reads it at its next check-in");
  }
}

function RunRecipientMenu(props: Pick<RunComposerProps, "to" | "onChangeTo">): ReactElement {
  const gt = useGT();
  const label = props.to === "driver" ? gt("To: Driver") : gt("To: Supervisor");
  return (
    <Menu
      accessible
      accessibilityLabel={label}
      accessibilityRole="button"
      actions={[
        {
          id: "supervisor",
          title: gt("Supervisor"),
          subtitle: gt("Reads it at its next check-in"),
          state: props.to === "supervisor" ? "on" : "off",
        },
        {
          id: "driver",
          title: gt("Driver"),
          subtitle: gt("Goes around the supervisor"),
          state: props.to === "driver" ? "on" : "off",
        },
      ]}
      onPressAction={({ nativeEvent: { event } }) => {
        if (event === "supervisor" || event === "driver") props.onChangeTo(event);
      }}
    >
      <View className="min-h-11 flex-row items-center px-2">
        <View className="flex-row items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-1.5">
          <Text className="shrink font-t3-medium text-xs" numberOfLines={1}>
            {label}
          </Text>
          <SymbolView name="chevron.down" size={10} tintColorClassName="accent-icon-muted" />
        </View>
      </View>
    </Menu>
  );
}

export function RunComposer({
  to = DEFAULT_RUN_RECIPIENT,
  ...props
}: RunComposerProps): ReactElement {
  const gt = useGT();
  const view = runComposerView({
    text: props.text,
    to,
    block: props.block,
    rateLimitedUntil: props.rateLimitedUntil,
  });
  const hint = useRunComposerHint(view.hint);
  const outbox = runOutboxMessages(props.outbox);
  const chrome = useComposerChrome();
  const bodyText = useComposerTextRole();
  const textStyle = useComposerTextStyle(bodyText);
  const editorRef = useRef<ComposerEditorHandle>(null);
  const latestText = useRef(props.text);
  const [selection, setSelection] = useState<ComposerEditorSelection>({ start: 0, end: 0 });
  const [contentHeight, setContentHeight] = useState(0);
  const ownerKey = useId();
  const placeholder = to === "driver" ? gt("Message the driver") : gt("Message the supervisor");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asynchronous dictation must see draft replacements made by the parent
  useLayoutEffect(() => {
    latestText.current = props.text;
  }, [latestText, props.text]);
  const changeText = (text: string) => {
    latestText.current = text;
    props.onChangeText(text);
  };

  const voiceInput = useVoiceInputController({
    ownerKey,
    label: placeholder,
    readDraftMessage: () => latestText.current,
    selection,
    disabled: props.block !== null || props.sending,
    onChangeDraftMessage: changeText,
    onChangeSelection: setSelection,
  });
  const voicePresentation = resolveVoiceComposerPresentation(
    voiceInput.state,
    voiceInput.elapsedSeconds,
  );
  const dictating = voicePresentation.statusKind === "active";
  const locked = props.sending || voiceInput.blocksSubmission;
  const sendDisabled = !view.canSend || locked;
  const sending = useRef(false);
  const [submission, setSubmission] = useState<{ to: PluginRunRole } | null>(null);
  const submitAfterFlush = useEffectEvent((recipient: PluginRunRole) => {
    if (!sendDisabled && recipient === to) props.onSend();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- waits for a pending native autocorrection to reach the controlled draft before sending
  useEffect(() => {
    if (submission === null || !sending.current) return;
    sending.current = false;
    submitAfterFlush(submission.to);
  }, [submission]);
  const send = () => {
    if (sendDisabled || sending.current) return;
    sending.current = true;
    void Promise.resolve(editorRef.current?.flushPendingInput()).then(
      () => setSubmission({ to }),
      () => {
        sending.current = false;
      },
    );
  };

  const editorInset = 6;
  const maxContentHeight = 4 * bodyText.lineHeight;
  const editorHeight =
    Math.ceil(Math.min(Math.max(contentHeight, bodyText.lineHeight), maxContentHeight)) +
    2 * editorInset;
  const sendLabel = gt("Send");

  return (
    <View className="gap-2 bg-screen px-3 pt-2 pb-1.5">
      {outbox.length > 0 ? (
        <ScrollView
          className="max-h-52 grow-0"
          contentContainerClassName="gap-2"
          keyboardShouldPersistTaps="handled"
        >
          {outbox.map((message) => (
            <RunMessageRow
              key={message.id}
              message={message}
              onRetry={() => props.onRetry(message)}
              onCancel={() => props.onCancel(message)}
            />
          ))}
        </ScrollView>
      ) : null}
      <ComposerSurface
        animateLayout={false}
        style={{
          borderRadius: chrome.borderRadius,
          borderCurve: "circular",
          overflow: "hidden",
          paddingVertical: chrome.paddingVertical,
        }}
      >
        <ComposerDictationError
          error={voiceInput.state.phase === "error" ? voiceInput.state.error : null}
          onDismiss={voiceInput.cancel}
        />
        <ComposerDictationDraftContent className="px-3.5" compact={false} hidden={dictating}>
          <ComposerEditor
            ref={editorRef}
            multiline
            value={props.text}
            readOnly={locked}
            selection={selection}
            onChangeText={changeText}
            onSelectionChange={setSelection}
            placeholder={placeholder}
            onSubmit={send}
            submitTitle={sendLabel}
            contentInsetVertical={editorInset}
            onContentSizeChange={({ height }) => setContentHeight(height)}
            scrollEnabled={Platform.OS === "android" || contentHeight >= maxContentHeight}
            style={{ height: editorHeight }}
            textStyle={textStyle}
          />
          <Text
            className={
              view.tone === "warning"
                ? "text-xs text-warning-foreground"
                : "text-xs text-foreground-muted"
            }
          >
            {hint}
          </Text>
        </ComposerDictationDraftContent>
        <ComposerDictationToolbar showsDictation={dictating}>
          <ComposerToolbarRow paddingTop={0} paddingBottom={0}>
            {dictating ? (
              <>
                <ComposerDictationCancelAction
                  size={chrome.controlSize}
                  presentation={voicePresentation}
                  onCancel={voiceInput.cancel}
                />
                <ComposerDictationStatus
                  audioLevels={voiceInput.audioLevels}
                  elapsedSeconds={voiceInput.elapsedSeconds}
                  phase={voiceInput.state.phase}
                  presentation={voicePresentation}
                />
                <ComposerDictationPrimaryAction
                  size={chrome.controlSize}
                  state={voiceInput.state}
                  presentation={voicePresentation}
                  isAvailable={voiceInput.isAvailable}
                  disabled={locked}
                  onStart={voiceInput.start}
                  onConfirm={voiceInput.stop}
                  onCancel={voiceInput.cancel}
                />
              </>
            ) : (
              <>
                <View className="min-w-0 flex-1 items-start">
                  <RunRecipientMenu to={to} onChangeTo={props.onChangeTo} />
                </View>
                <ComposerDictationStartAction
                  size={chrome.controlSize}
                  state={voiceInput.state}
                  isAvailable={voiceInput.isAvailable}
                  disabled={locked || props.block !== null}
                  onStart={voiceInput.start}
                  onCancel={voiceInput.cancel}
                />
                <ComposerActionButton
                  size={chrome.controlSize}
                  accessibilityLabel={props.sending ? gt("Sending") : sendLabel}
                  icon="arrow.up"
                  variant="primary"
                  disabled={sendDisabled}
                  onPress={send}
                />
              </>
            )}
          </ComposerToolbarRow>
        </ComposerDictationToolbar>
      </ComposerSurface>
    </View>
  );
}
