import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ThreadShareMode } from "@t3tools/contracts/teamMesh";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { teamMeshEnvironment } from "../../state/teamMesh.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { FieldRow } from "../settings/controls.tsx";

function errorText(result: AsyncResult.AsyncResult<unknown, unknown>, fallback: string): string {
  if (AsyncResult.isFailure(result)) {
    const err = squashAtomCommandFailure(result);
    if (err instanceof Error && err.message.trim().length > 0) return err.message;
  }
  return fallback;
}

export function ThreadTeamScreen() {
  const theme = useTheme();
  const m = useMessages();
  const params = useRoute().params as DetailRoutes["ThreadTeam"];
  const { environmentId, threadId } = params;

  const sharingResult = useAtomValue(
    teamMeshEnvironment.threadSharing({ environmentId, input: { threadId } }),
  );
  const notesResult = useAtomValue(
    teamMeshEnvironment.threadNotes({ environmentId, input: { threadId } }),
  );
  const presenceResult = useAtomValue(teamMeshEnvironment.presence({ environmentId, input: {} }));

  const [noteBody, setNoteBody] = useState("");
  const [targetMemberId, setTargetMemberId] = useState("");
  const [handoffNote, setHandoffNote] = useState("");
  const [noteKey, setNoteKey] = useState(0);
  const [handoffKey, setHandoffKey] = useState(0);
  const [savingNote, setSavingNote] = useState(false);
  const [sendingHandoff, setSendingHandoff] = useState(false);

  useEffect(() => {
    void runAtomCommand(
      appAtomRegistry,
      teamMeshEnvironment.updatePresence,
      { environmentId, input: { threadId, typing: false } },
      { reportFailure: false },
    );
    return () => {
      void runAtomCommand(
        appAtomRegistry,
        teamMeshEnvironment.updatePresence,
        { environmentId, input: { threadId: null, typing: false } },
        { reportFailure: false },
      );
    };
  }, [environmentId, threadId]);

  const sharing = AsyncResult.isSuccess(sharingResult) ? sharingResult.value : null;
  const mode: ThreadShareMode = sharing?.mode ?? "private";
  const notes = AsyncResult.isSuccess(notesResult) ? notesResult.value.notes : [];
  const viewers = AsyncResult.isSuccess(presenceResult)
    ? (presenceResult.value.byThread[threadId] ?? [])
    : [];

  const handleModeChange = async (nextMode: ThreadShareMode) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      teamMeshEnvironment.setThreadSharing,
      {
        environmentId,
        input: {
          threadId,
          mode: nextMode,
          collaboratorMemberIds: sharing?.collaboratorMemberIds ?? [],
        },
      },
      { reportFailure: false },
    );
    if (AsyncResult.isFailure(result)) {
      void showAlert(
        m(msg("Could not update sharing")),
        errorText(result, m(msg("Could not update thread visibility."))),
      );
    }
  };

  const handleAddNote = async () => {
    if (!noteBody.trim()) return;
    setSavingNote(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      teamMeshEnvironment.addThreadNote,
      { environmentId, input: { threadId, body: noteBody.trim() } },
      { reportFailure: false },
    );
    setSavingNote(false);
    if (result._tag === "Success") {
      setNoteBody("");
      setNoteKey((key) => key + 1);
      return;
    }
    void showAlert(
      m(msg("Could not add note")),
      errorText(result, m(msg("Could not save team note."))),
    );
  };

  const handleSendThread = async () => {
    setSendingHandoff(true);
    const trimmedTarget = targetMemberId.trim();
    const result = await runAtomCommand(
      appAtomRegistry,
      teamMeshEnvironment.sendThreadToTeammate,
      {
        environmentId,
        input: {
          threadId,
          toMemberId: trimmedTarget.length > 0 ? trimmedTarget : null,
          ...(handoffNote.trim() ? { note: handoffNote.trim() } : {}),
          grantCollaborator: true,
        },
      },
      { reportFailure: false },
    );
    setSendingHandoff(false);
    if (result._tag === "Success") {
      setTargetMemberId("");
      setHandoffNote("");
      setHandoffKey((key) => key + 1);
      void showAlert(m(msg("Sent to teammate")), m(msg("This thread is now in their team inbox.")));
      return;
    }
    void showAlert(
      m(msg("Could not send thread")),
      errorText(result, m(msg("Could not hand off this thread."))),
    );
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <ScrollPage gap={20} paddingTop={16} paddingBottom={24} paddingHorizontal={20}>
        <GroupedSection title={m(msg("Live presence"))}>
          <View layout={{ padding: 14 }}>
            <Text
              fontSize={14}
              color={viewers.length === 0 ? theme.muted : theme.foreground}
              numberOfLines={0}
            >
              {viewers.length === 0
                ? m(msg("No other teammates are currently viewing this thread."))
                : viewers.map((viewer) => viewer.name).join(", ")}
            </Text>
          </View>
        </GroupedSection>

        <GroupedSection
          title={m(msg("Thread access"))}
          footer={m(
            msg("Shared and Team threads let teammates co-prompt the same agent run together."),
          )}
        >
          <View layout={{ padding: 14 }}>
            <SegmentedControl
              compact
              options={[
                { value: "private", label: m(msg("Private")) },
                { value: "shared", label: m(msg("Shared")) },
                { value: "team", label: m(msg("Team")) },
              ]}
              selected={mode}
              onSelect={(next) => void handleModeChange(next)}
            />
          </View>
        </GroupedSection>

        <GroupedSection
          title={m(msg("Team notes"))}
          footer={m(msg("Human-only notes stay beside the thread without waking the agent."))}
          separated
        >
          {notes.map((note) => (
            <View key={note.id} layout={{ padding: 14, gap: 4 }}>
              <Text fontSize={12} fontWeight="semibold" color={theme.muted}>
                {note.authorName}
              </Text>
              <Text fontSize={14} color={theme.foreground} numberOfLines={0}>
                {note.body}
              </Text>
            </View>
          ))}
          <FieldRow
            key={`note-${noteKey}`}
            defaultValue={noteBody}
            placeholder={m(msg("Leave a note for teammates..."))}
            multiline
            onChange={setNoteBody}
          />
          <View layout={{ paddingLeft: 14, paddingRight: 14, paddingBottom: 14 }}>
            <Button
              label={savingNote ? m(msg("Posting...")) : m(msg("Post note"))}
              compact
              fullWidth
              disabled={savingNote || !noteBody.trim()}
              onPress={() => void handleAddNote()}
            />
          </View>
        </GroupedSection>

        <GroupedSection
          title={m(msg("Send thread to teammate"))}
          footer={m(msg("Leave Member ID empty to send to the machine owner."))}
          separated
        >
          <FieldRow
            key={`member-${handoffKey}`}
            label={m(msg("Member ID"))}
            defaultValue={targetMemberId}
            placeholder={m(msg("Teammate ID (or empty for owner)"))}
            verbatim
            onChange={setTargetMemberId}
          />
          <FieldRow
            key={`msg-${handoffKey}`}
            label={m(msg("Message"))}
            defaultValue={handoffNote}
            placeholder={m(msg("Optional handoff context"))}
            onChange={setHandoffNote}
          />
          <View layout={{ paddingLeft: 14, paddingRight: 14, paddingBottom: 14 }}>
            <Button
              label={sendingHandoff ? m(msg("Sending...")) : m(msg("Send to inbox"))}
              tone="primary"
              compact
              fullWidth
              disabled={sendingHandoff}
              onPress={() => void handleSendThread()}
            />
          </View>
        </GroupedSection>
      </ScrollPage>
    </View>
  );
}
