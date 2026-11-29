import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { BotMemoryFile, BotWithLiveState, EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, TextInput, View } from "react-native";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import * as Dialog from "../../../components/ui/Dialog";
import { ErrorBanner } from "../../../components/ui/ErrorBanner";
import { ListSection } from "../../../components/ui/ListSection";
import { Notice } from "../../../components/ui/Notice";
import { cn } from "../../../lib/cn";
import { botEnvironment } from "../../../state/bots";
import { useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import { isBotConflictError, isProtectedBotMemoryFile, normalizeTopicFilePath } from "../botsModel";

export function BotMemorySection(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotWithLiveState;
}) {
  const gt = useGT();
  const memoryQuery = useEnvironmentQuery(
    botEnvironment.memoryList({
      environmentId: props.environmentId,
      input: { botId: props.bot.id },
    }),
  );
  const files = memoryQuery.data?.files ?? [];

  const canWrite = useAtomValue(botEnvironment.memoryWrite.permissionAtom(props.environmentId));
  const canDelete = useAtomValue(botEnvironment.memoryDelete.permissionAtom(props.environmentId));
  const writeMemory = useAtomCommand(botEnvironment.memoryWrite);
  const deleteMemory = useAtomCommand(botEnvironment.memoryDelete);

  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [draftContent, setDraftContent] = useState("");
  const [expectedSha256, setExpectedSha256] = useState<string | null>(null);
  const [conflictDetected, setConflictDetected] = useState(false);
  const [reloadingConflict, setReloadingConflict] = useState<{
    readonly path: string;
    readonly baseline: typeof memoryQuery.successResult;
  } | null>(null);
  const [newTopicName, setNewTopicName] = useState("");
  const [saving, setSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  if (
    reloadingConflict !== null &&
    memoryQuery.successResult !== null &&
    memoryQuery.successResult !== reloadingConflict.baseline
  ) {
    const latest = memoryQuery.successResult.value.files.find(
      (file) => file.relativePath === reloadingConflict.path,
    );
    setReloadingConflict(null);
    if (latest) {
      setDraftContent(latest.content);
      setExpectedSha256(latest.sha256);
      setConflictDetected(false);
    } else {
      setSelectedPath(null);
      setDraftContent("");
      setExpectedSha256(null);
      setConflictDetected(false);
    }
  }

  const openFile = (file: BotMemoryFile) => {
    setSelectedPath(file.relativePath);
    setDraftContent(file.content);
    setExpectedSha256(file.sha256);
    setConflictDetected(false);
    setReloadingConflict(null);
    setErrorMessage(null);
  };

  const handleSave = async () => {
    if (!selectedPath || !canWrite || saving) return;
    setSaving(true);
    setErrorMessage(null);
    setConflictDetected(false);
    const result = await writeMemory({
      environmentId: props.environmentId,
      input: {
        botId: props.bot.id,
        relativePath: selectedPath,
        content: draftContent,
        expectedSha256,
      },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        if (isBotConflictError(failure)) {
          setConflictDetected(true);
        } else {
          setErrorMessage(
            failure instanceof Error ? failure.message : gt("Failed to save memory file."),
          );
        }
      }
      return;
    }
    setExpectedSha256(result.value.file.sha256);
    setDraftContent(result.value.file.content);
  };

  const handleReloadAfterConflict = () => {
    if (!selectedPath || reloadingConflict !== null) return;
    setReloadingConflict({ path: selectedPath, baseline: memoryQuery.successResult });
    memoryQuery.refresh();
  };

  const handleCreateTopic = async () => {
    const relativePath = normalizeTopicFilePath(newTopicName);
    if (!relativePath || !canWrite || saving) return;
    setSaving(true);
    setErrorMessage(null);
    const initialContent = `# ${newTopicName.trim()}\n\n`;
    const result = await writeMemory({
      environmentId: props.environmentId,
      input: {
        botId: props.bot.id,
        relativePath,
        content: initialContent,
      },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setErrorMessage(
          failure instanceof Error ? failure.message : gt("Failed to create topic file."),
        );
      }
      return;
    }
    setNewTopicName("");
    openFile(result.value.file);
  };

  const handleDeleteFile = (file: BotMemoryFile) => {
    if (!canDelete || isProtectedBotMemoryFile(file.relativePath) || saving) return;
    Dialog.alert(
      gt("Delete {path}?", { path: file.relativePath }),
      gt("This topic memory file will be removed permanently."),
      [
        { text: gt("Cancel"), style: "cancel" },
        {
          text: gt("Delete"),
          style: "destructive",
          onPress: async () => {
            setSaving(true);
            setErrorMessage(null);
            const result = await deleteMemory({
              environmentId: props.environmentId,
              input: { botId: props.bot.id, relativePath: file.relativePath },
            });
            setSaving(false);
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const failure = squashAtomCommandFailure(result);
              setErrorMessage(
                failure instanceof Error ? failure.message : gt("Failed to delete memory file."),
              );
              return;
            }
            if (selectedPath === file.relativePath) {
              setSelectedPath(null);
              setDraftContent("");
              setExpectedSha256(null);
            }
          },
        },
      ],
    );
  };

  return (
    <View className="gap-4">
      {props.bot.identityDrift ? (
        <Notice
          tone="default"
          message={gt(
            "IDENTITY.md has changed since the bot's last verified identity hash. Review it below.",
          )}
        />
      ) : null}
      {errorMessage ? <ErrorBanner message={errorMessage} /> : null}
      {memoryQuery.error ? <ErrorBanner message={memoryQuery.error} /> : null}
      {conflictDetected ? (
        <View className="gap-2 rounded-2xl border border-warning bg-grouped-card p-3.5">
          <Text textRole="footnote" className="font-t3-medium text-foreground">
            {gt("This file was updated on the server while you were editing.")}
          </Text>
          <Button
            label={gt("Reload latest")}
            tone="secondary"
            size="compact"
            loading={reloadingConflict !== null}
            disabled={reloadingConflict !== null}
            onPress={handleReloadAfterConflict}
          />
        </View>
      ) : null}

      <ListSection title={gt("Memory files")}>
        {memoryQuery.isPending && files.length === 0 ? (
          <View className="items-center py-6">
            <AppActivityIndicator />
          </View>
        ) : files.length === 0 ? (
          <View className="p-4">
            <Text textRole="footnote" className="text-foreground-muted">
              {gt("No memory files found.")}
            </Text>
          </View>
        ) : (
          files.map((file, index) => {
            const active = selectedPath === file.relativePath;
            const deletable = !isProtectedBotMemoryFile(file.relativePath) && canDelete;
            return (
              <Pressable
                key={file.relativePath}
                accessibilityRole="button"
                onPress={() => openFile(file)}
                className={cn(
                  "flex-row items-center justify-between gap-3 px-4 py-3 active:opacity-70",
                  index > 0 && "border-t border-border",
                  active && "bg-subtle",
                )}
              >
                <View className="min-w-0 flex-1 gap-0.5">
                  <Text className="text-base font-t3-medium text-foreground" numberOfLines={1}>
                    {file.relativePath}
                  </Text>
                  <Text textRole="caption" className="text-foreground-muted">
                    {gt("{bytes} bytes", { bytes: String(file.byteLength) })}
                  </Text>
                </View>
                {deletable ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt("Delete {path}", { path: file.relativePath })}
                    hitSlop={8}
                    onPress={() => handleDeleteFile(file)}
                  >
                    <SymbolView name="trash" size={16} tintColorClassName="accent-danger" />
                  </Pressable>
                ) : null}
              </Pressable>
            );
          })
        )}
      </ListSection>

      {selectedPath ? (
        <ListSection title={selectedPath}>
          <View className="gap-3 p-4">
            <TextInput
              value={draftContent}
              onChangeText={setDraftContent}
              multiline
              numberOfLines={10}
              editable={canWrite}
              className="min-h-[200px] rounded-xl border border-border bg-screen p-3 font-mono text-sm text-foreground"
              textAlignVertical="top"
            />
            <View className="flex-row gap-2">
              <Button
                label={gt("Save file")}
                tone="primary"
                size="compact"
                loading={saving}
                disabled={!canWrite || saving}
                onPress={() => void handleSave()}
              />
              <Button
                label={gt("Close")}
                tone="secondary"
                size="compact"
                onPress={() => setSelectedPath(null)}
              />
            </View>
          </View>
        </ListSection>
      ) : null}

      <ListSection title={gt("New topic file")}>
        <View className="gap-3 p-4">
          <TextInput
            value={newTopicName}
            onChangeText={setNewTopicName}
            placeholder={gt("deploy-checklist")}
            autoCapitalize="none"
            autoCorrect={false}
            className="rounded-xl border border-border bg-screen px-3.5 py-2.5 text-base text-foreground"
            placeholderTextColor="#888888"
          />
          <Button
            label={gt("Create topic")}
            icon="plus"
            tone="secondary"
            size="compact"
            loading={saving}
            disabled={!canWrite || saving || normalizeTopicFilePath(newTopicName).length === 0}
            onPress={() => void handleCreateTopic()}
          />
        </View>
      </ListSection>
    </View>
  );
}
