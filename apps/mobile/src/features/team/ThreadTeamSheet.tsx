import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadShareMode } from "@t3tools/contracts/teamMesh";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { Platform, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { teamMeshEnvironment } from "../../state/teamMesh";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";

const TITLE = msg("Team collaboration");

type ThreadTeamTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

function errorText(result: AsyncResult.AsyncResult<unknown, unknown>, fallback: string): string {
  if (AsyncResult.isFailure(result)) {
    const err = squashAtomCommandFailure(result);
    if (err instanceof Error && err.message.trim().length > 0) return err.message;
  }
  return fallback;
}

export function ThreadTeamSheet({ route }: StaticScreenProps<ThreadTeamTarget>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { environmentId, threadId } = route.params;

  const sharingResult = useAtomValue(
    teamMeshEnvironment.threadSharing({ environmentId, input: { threadId } }),
  );
  const notesResult = useAtomValue(
    teamMeshEnvironment.threadNotes({ environmentId, input: { threadId } }),
  );
  const presenceResult = useAtomValue(teamMeshEnvironment.presence({ environmentId, input: {} }));

  const setThreadSharing = useAtomCommand(teamMeshEnvironment.setThreadSharing, {
    reportFailure: false,
  });
  const addThreadNote = useAtomCommand(teamMeshEnvironment.addThreadNote, { reportFailure: false });
  const sendThread = useAtomCommand(teamMeshEnvironment.sendThreadToTeammate, {
    reportFailure: false,
  });
  const updatePresence = useAtomCommand(teamMeshEnvironment.updatePresence, {
    reportFailure: false,
  });

  const [noteBody, setNoteBody] = useState("");
  const [targetMemberId, setTargetMemberId] = useState("");
  const [handoffNote, setHandoffNote] = useState("");
  const [savingNote, setSavingNote] = useState(false);
  const [sendingHandoff, setSendingHandoff] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reports live viewing presence to the server while this sheet is open
  useEffect(() => {
    void updatePresence({ environmentId, input: { threadId, typing: false } });
    return () => {
      void updatePresence({ environmentId, input: { threadId: null, typing: false } });
    };
  }, [environmentId, threadId, updatePresence]);

  const sharing = AsyncResult.isSuccess(sharingResult) ? sharingResult.value : null;
  const mode: ThreadShareMode = sharing?.mode ?? "private";
  const notes = AsyncResult.isSuccess(notesResult) ? notesResult.value.notes : [];
  const viewers = AsyncResult.isSuccess(presenceResult)
    ? (presenceResult.value.byThread[threadId] ?? [])
    : [];

  const handleModeChange = async (nextMode: ThreadShareMode) => {
    const result = await setThreadSharing({
      environmentId,
      input: {
        threadId,
        mode: nextMode,
        collaboratorMemberIds: sharing?.collaboratorMemberIds ?? [],
      },
    });
    if (AsyncResult.isFailure(result)) {
      Dialog.alert(
        gt`Could not update sharing`,
        errorText(result, gt`Could not update thread visibility.`),
      );
    }
  };

  const handleAddNote = async () => {
    if (!noteBody.trim()) return;
    setSavingNote(true);
    const result = await addThreadNote({
      environmentId,
      input: { threadId, body: noteBody.trim() },
    });
    setSavingNote(false);
    if (result._tag === "Success") {
      setNoteBody("");
      return;
    }
    Dialog.alert(gt`Could not add note`, errorText(result, gt`Could not save team note.`));
  };

  const handleSendThread = async () => {
    setSendingHandoff(true);
    const trimmedTarget = targetMemberId.trim();
    const result = await sendThread({
      environmentId,
      input: {
        threadId,
        toMemberId: trimmedTarget.length > 0 ? trimmedTarget : null,
        ...(handoffNote.trim() ? { note: handoffNote.trim() } : {}),
        grantCollaborator: true,
      },
    });
    setSendingHandoff(false);
    if (result._tag === "Success") {
      setTargetMemberId("");
      setHandoffNote("");
      Dialog.alert(gt`Sent to teammate`, gt`This thread is now in their team inbox.`);
      return;
    }
    Dialog.alert(gt`Could not send thread`, errorText(result, gt`Could not hand off this thread.`));
  };

  const close = () => navigation.goBack();
  const content = (
    <ScrollView
      nestedScrollEnabled
      className="flex-1"
      contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
      contentContainerClassName="gap-5 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 12 }}
    >
      <SettingsSection title={gt`Live presence`}>
        <View className="px-4 py-3">
          {viewers.length === 0 ? (
            <Text className="text-sm text-foreground-muted">
              <T>No other teammates are currently viewing this thread.</T>
            </Text>
          ) : (
            <Text className="text-sm text-foreground">
              {viewers.map((viewer) => viewer.name).join(", ")}
            </Text>
          )}
        </View>
      </SettingsSection>

      <SettingsSection
        title={gt`Thread access`}
        footer={gt`Shared and Team threads let teammates co-prompt the same agent run together.`}
      >
        <View className="px-4 py-3">
          <SegmentedControl
            options={[
              { value: "private", label: gt`Private` },
              { value: "shared", label: gt`Shared` },
              { value: "team", label: gt`Team` },
            ]}
            selected={mode}
            onSelect={(next) => void handleModeChange(next)}
            size="compact"
          />
        </View>
      </SettingsSection>

      <SettingsSection
        title={gt`Team notes`}
        footer={gt`Human-only notes stay beside the thread without waking the agent.`}
      >
        {notes.map((note) => (
          <View key={note.id} className="gap-1 px-4 py-2.5">
            <Text className="text-xs font-medium text-foreground-muted">{note.authorName}</Text>
            <Text className="text-sm text-foreground">{note.body}</Text>
          </View>
        ))}
        <ListInputRow
          accessibilityLabel={gt`Team note`}
          value={noteBody}
          onChangeText={setNoteBody}
          placeholder={gt`Leave a note for teammates...`}
          multiline
        />
        <View className="px-4 pb-3">
          <Button
            label={savingNote ? gt`Posting...` : gt`Post note`}
            size="compact"
            fullWidth
            disabled={savingNote || !noteBody.trim()}
            onPress={() => void handleAddNote()}
          />
        </View>
      </SettingsSection>

      <SettingsSection
        title={gt`Send thread to teammate`}
        footer={gt`Leave Member ID empty to send to the machine owner.`}
      >
        <ListInputRow
          label={gt`Member ID`}
          value={targetMemberId}
          onChangeText={setTargetMemberId}
          placeholder={gt`Teammate ID (or empty for owner)`}
          keyboard="verbatim"
        />
        <ListInputRow
          label={gt`Message`}
          value={handoffNote}
          onChangeText={setHandoffNote}
          placeholder={gt`Optional handoff context`}
        />
        <View className="px-4 pb-3">
          <Button
            label={sendingHandoff ? gt`Sending...` : gt`Send to inbox`}
            tone="primary"
            size="compact"
            fullWidth
            disabled={sendingHandoff}
            onPress={() => void handleSendThread()}
          />
        </View>
      </SettingsSection>
    </ScrollView>
  );

  if (Platform.OS === "ios") {
    return (
      <View collapsable={false} className="flex-1 bg-sheet">
        <SheetHeader presentation="native" title={m(TITLE)} onClose={close} />
        {content}
      </View>
    );
  }

  return (
    <View collapsable={false} className="flex-1 bg-header">
      <NativeStackScreenOptions options={{ sheetCornerRadius: 28 }} />
      <AppBar sheet title={m(TITLE)} hideBottomBorder onBack={close} />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}
