import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { ScrollView, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { KeyboardSheetBody } from "../../components/ui/KeyboardSheetBody";
import { Sheet } from "../../components/ui/Sheet";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

export function BotMemorySheet(props: {
  readonly environmentId: EnvironmentId;
  readonly botCustomInstructions: string;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const memoryQuery = useEnvironmentQuery(
    serverEnvironment.botMemory({ environmentId: props.environmentId, input: {} }),
  );
  const canUpdateMemory = useAtomValue(
    serverEnvironment.botMemoryUpdate.permissionAtom(props.environmentId),
  );
  const canUpdateInstructions = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(props.environmentId),
  );
  const updateMemory = useAtomCommand(serverEnvironment.botMemoryUpdate, {
    reportFailure: false,
  });
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const [memoryDraft, setMemoryDraft] = useState<string | null>(null);
  const [instructionsDraft, setInstructionsDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const memory = memoryQuery.data;
  const memoryText = memoryDraft ?? memory?.content ?? "";
  const memoryDirty = memoryDraft !== null && memoryDraft !== (memory?.content ?? "");
  const instructionsText = instructionsDraft ?? props.botCustomInstructions;
  const instructionsDirty =
    instructionsDraft !== null && instructionsDraft !== props.botCustomInstructions;

  const fail = (title: string, error: unknown) => {
    Dialog.alert(title, errorDisplayMessage(error, m) ?? m(msg("An error occurred.")));
  };

  const save = async () => {
    if (saving) return;
    if (memoryDirty && !canUpdateMemory) return;
    if (instructionsDirty && !canUpdateInstructions) return;
    setSaving(true);
    if (memoryDirty) {
      const result = await updateMemory({
        environmentId: props.environmentId,
        input: {
          mode: "replace",
          content: memoryText,
          ...(memory?.revision === undefined ? {} : { expectedRevision: memory.revision }),
        },
      });
      if (result._tag !== "Success") {
        setSaving(false);
        if (!isAtomCommandInterrupted(result)) {
          fail(gt`Could not save memory`, squashAtomCommandFailure(result));
        }
        return;
      }
      setMemoryDraft(null);
    }
    if (instructionsDirty) {
      const result = await updateSettings({
        environmentId: props.environmentId,
        input: { patch: { botCustomInstructions: instructionsText } },
      });
      if (result._tag !== "Success") {
        setSaving(false);
        if (!isAtomCommandInterrupted(result)) {
          fail(gt`Could not save instructions`, squashAtomCommandFailure(result));
        }
        return;
      }
      setInstructionsDraft(null);
    }
    setSaving(false);
    if (memoryDirty || instructionsDirty) props.onClose();
  };

  return (
    <Sheet title={gt`Memory & instructions`} onClose={props.onClose} expanded>
      <KeyboardSheetBody
        toolbar={
          <>
            <Button
              label={gt`Close`}
              size="inline"
              tone="secondary"
              disabled={saving}
              onPress={props.onClose}
            />
            <Button
              label={gt`Save`}
              size="inline"
              tone="primary"
              loading={saving}
              disabled={
                saving ||
                (!memoryDirty && !instructionsDirty) ||
                (memoryDirty && !canUpdateMemory) ||
                (instructionsDirty && !canUpdateInstructions)
              }
              onPress={() => void save()}
            />
          </>
        }
      >
        <ScrollView
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingTop: 4, paddingBottom: 24, gap: 20 }}
        >
          <View className="gap-2">
            <Text className="text-sm font-t3-semibold text-foreground">
              {gt({ context: "bot details item: persistent MEMORY.md notes" })`Memory`}
            </Text>
            <Text className="text-xs text-foreground-muted">
              {gt`Durable notes the assistant keeps across conversations.`}
            </Text>
            {memoryQuery.error !== null ? (
              <Text className="text-xs text-danger-foreground">{memoryQuery.error}</Text>
            ) : null}
            {memory === null && memoryQuery.isPending ? (
              <View className="items-center py-4">
                <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
              </View>
            ) : (
              <AppTextInput
                accessibilityLabel={gt`Bot memory`}
                value={memoryText}
                onChangeText={setMemoryDraft}
                editable={canUpdateMemory && !saving}
                multiline
                numberOfLines={8}
                textAlignVertical="top"
                className="min-h-40 rounded-xl border border-border px-3 py-2.5 font-mono text-sm text-foreground"
              />
            )}
            {memoryQuery.error !== null || (memory === null && memoryQuery.isPending) ? null : (
              <View className="flex-row justify-end">
                <Button
                  label={gt`Reload memory`}
                  size="inline"
                  tone="text"
                  loading={memoryQuery.isPending}
                  onPress={memoryQuery.refresh}
                />
              </View>
            )}
          </View>
          <View className="gap-2">
            <Text className="text-sm font-t3-semibold text-foreground">
              {gt`Custom instructions`}
            </Text>
            <Text className="text-xs text-foreground-muted">
              {gt`Standing guidance synced into the assistant's AGENTS.md.`}
            </Text>
            <AppTextInput
              accessibilityLabel={gt`Custom instructions`}
              value={instructionsText}
              onChangeText={setInstructionsDraft}
              editable={canUpdateInstructions && !saving}
              multiline
              numberOfLines={5}
              textAlignVertical="top"
              placeholder={gt`Add personality, preferences, or standing instructions…`}
              className="min-h-28 rounded-xl border border-border px-3 py-2.5 text-sm text-foreground"
            />
          </View>
        </ScrollView>
      </KeyboardSheetBody>
    </Sheet>
  );
}
