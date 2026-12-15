import { useAtomValue } from "@effect/atom-react";
import {
  createFeedbackInbox,
  canCancelFeedback,
  feedbackFixLabel,
} from "@t3tools/client-runtime/feedback-fix";
import { managedRelaySessionAtom, type ManagedRelaySession } from "@t3tools/client-runtime/relay";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Platform, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { uuidv4 } from "../../lib/uuid";
import { ScheduledTaskPromptField } from "../settings/components/ScheduledTaskPromptField";
import { useVoiceInputController } from "../voice-input/useVoiceInputController";

export function useFeedbackSheet() {
  const session = useAtomValue(managedRelaySessionAtom);
  const [openFor, setOpenFor] = useState<string | null>(null);
  return {
    onOpen: session ? () => setOpenFor(session.accountId) : undefined,
    sheet: session ? (
      <FeedbackSheet
        key={session.accountId}
        session={session}
        open={openFor === session.accountId}
        onClose={() => setOpenFor(null)}
      />
    ) : null,
  };
}
function FeedbackSheet({
  session,
  open,
  onClose,
}: {
  session: ManagedRelaySession;
  open: boolean;
  onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [inbox] = useState(() =>
    createFeedbackInbox(Platform.OS === "ios" ? "ios" : "android", uuidv4, session),
  );
  const { text, busy, items, error } = useSyncExternalStore(inbox.subscribe, inbox.snapshot);
  const [selection, setSelection] = useState({ start: 0, end: 0 });
  const voice = useVoiceInputController({
    ownerKey: open ? "feedback" : null,
    label: gt`Feedback`,
    selection,
    readDraftMessage: () => inbox.snapshot().text,
    onChangeSelection: setSelection,
    onChangeDraftMessage: inbox.change,
    disabled: busy || !open,
  });
  const discard = voice.discard;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refresh account receipts when the native sheet opens and release dictation on dismiss
  useEffect(() => {
    if (!open) return;
    void inbox.refresh();
    return discard;
  }, [open, inbox, discard]);
  if (!open) return null;
  return (
    <Sheet title={gt`Feedback`} onClose={onClose}>
      <SheetScrollView keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets>
        <View className="gap-3 pt-4">
          <Text className="px-4 text-sm text-foreground-muted">{gt`A private sandbox prepares a fix. A maintainer reviews it before it goes live.`}</Text>
          <ScheduledTaskPromptField
            label={gt`Feedback`}
            placeholder={gt`What should S3 Code do differently?`}
            maxLength={2000}
            value={text}
            selection={selection}
            onChangeSelection={setSelection}
            onChange={inbox.change}
            disabled={busy}
            voiceInput={voice}
          />
          <View className="gap-3 px-4">
            <Button
              label={gt`Start fix`}
              tone="primary"
              disabled={busy || !text.trim() || text.length > 2000 || voice.blocksSubmission}
              onPress={() =>
                void inbox.submit()?.then(() => {
                  if (!inbox.snapshot().text) setSelection({ start: 0, end: 0 });
                })
              }
            />
            {error !== null ? (
              <Text accessibilityRole="alert" className="text-sm text-danger">
                {m(error)}
              </Text>
            ) : null}
            {items.length > 0 ? (
              <View className="flex-row items-center justify-between">
                <Text className="font-semibold text-foreground">{gt`Recent feedback`}</Text>
                <Button
                  size="compact"
                  tone="text"
                  label={gt`Refresh`}
                  disabled={busy}
                  onPress={() => void inbox.refresh()}
                />
              </View>
            ) : null}
            {items.map((item) => (
              <View key={item.id} className="flex-row items-center gap-2">
                <View className="flex-1 gap-1">
                  <Text numberOfLines={2} className="text-foreground">
                    {item.text}
                  </Text>
                  <Text className="text-sm text-foreground-muted">{feedbackFixLabel(item, m)}</Text>
                </View>
                {canCancelFeedback(item) ? (
                  <Button
                    label={gt`Cancel`}
                    size="compact"
                    disabled={busy}
                    onPress={() => void inbox.cancel(item.id)}
                  />
                ) : null}
              </View>
            ))}
          </View>
        </View>
      </SheetScrollView>
    </Sheet>
  );
}
