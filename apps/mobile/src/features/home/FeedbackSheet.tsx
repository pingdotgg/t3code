import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  createFeedbackInbox,
  canCancelFeedback,
  feedbackFixLabel,
} from "@t3tools/client-runtime/feedback-fix";
import { managedRelaySessionAtom, type ManagedRelaySession } from "@t3tools/client-runtime/relay";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Platform, View } from "react-native";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { rootNavigationRef } from "../../lib/rootNavigation";
import { uuidv4 } from "../../lib/uuid";
import { ScheduledTaskPromptField } from "../settings/components/ScheduledTaskPromptField";
import { useVoiceInputController } from "../voice-input/useVoiceInputController";

/** Opens feedback from the workspace tab bars, or undefined while no S3 Connect account is signed in. */
export function useOpenFeedback() {
  const signedIn = useAtomValue(managedRelaySessionAtom) !== null;
  return signedIn ? () => rootNavigationRef.navigate("Feedback") : undefined;
}

/** The Feedback route. A route rather than a sheet in the workspace, since every tab bar opens it. */
export function FeedbackSheet() {
  const gt = useGT();
  const navigation = useNavigation();
  const session = useAtomValue(managedRelaySessionAtom);
  const close = () => navigation.goBack();
  // A new account starts a new inbox; signed out, there is no one to send feedback as.
  const form = session ? <FeedbackForm key={session.accountId} session={session} /> : null;
  return Platform.OS === "ios" ? (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader presentation="native" title={gt`Feedback`} onClose={close} />
      {form}
    </View>
  ) : (
    <View collapsable={false} className="flex-1 bg-header">
      <AppBar sheet title={gt`Feedback`} hideBottomBorder onBack={close} />
      <ScreenContent>{form}</ScreenContent>
    </View>
  );
}

function FeedbackForm({ session }: { session: ManagedRelaySession }) {
  const gt = useGT();
  const m = useMessages();
  const [inbox] = useState(() =>
    createFeedbackInbox(Platform.OS === "ios" ? "ios" : "android", uuidv4, session),
  );
  const { text, busy, items, error } = useSyncExternalStore(inbox.subscribe, inbox.snapshot);
  const [selection, setSelection] = useState({ start: 0, end: 0 });
  const voice = useVoiceInputController({
    ownerKey: "feedback",
    label: gt`Feedback`,
    selection,
    readDraftMessage: () => inbox.snapshot().text,
    onChangeSelection: setSelection,
    onChangeDraftMessage: inbox.change,
    disabled: busy,
  });
  const discard = voice.discard;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refresh account receipts when the sheet opens and release dictation when it closes
  useEffect(() => {
    void inbox.refresh();
    return discard;
  }, [inbox, discard]);
  return (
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
  );
}
