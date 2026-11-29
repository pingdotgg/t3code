import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { BotPlaybook, BotWithLiveState, EnvironmentId, ThreadId } from "@t3tools/contracts";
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
import { cn } from "../../../lib/cn";
import { botEnvironment } from "../../../state/bots";
import { useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import { isBotConflictError, normalizePlaybookSlug } from "../botsModel";

export function BotPlaybooksSection(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotWithLiveState;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const playbooksQuery = useEnvironmentQuery(
    botEnvironment.playbooksList({
      environmentId: props.environmentId,
      input: { botId: props.bot.id },
    }),
  );
  const playbooks = playbooksQuery.data?.playbooks ?? [];

  const isArchived = props.bot.archivedAt !== null;
  const canSave = useAtomValue(botEnvironment.playbooksSave.permissionAtom(props.environmentId));
  const canDelete = useAtomValue(
    botEnvironment.playbooksDelete.permissionAtom(props.environmentId),
  );
  const canLaunch = useAtomValue(botEnvironment.threadsLaunch.permissionAtom(props.environmentId));

  const savePlaybook = useAtomCommand(botEnvironment.playbooksSave);
  const deletePlaybook = useAtomCommand(botEnvironment.playbooksDelete);
  const launchThread = useAtomCommand(botEnvironment.threadsLaunch);

  const [editingSlug, setEditingSlug] = useState<string | null>(null);
  const [slugInput, setSlugInput] = useState("");
  const [titleInput, setTitleInput] = useState("");
  const [descriptionInput, setDescriptionInput] = useState("");
  const [contentInput, setContentInput] = useState("");
  const [expectedSha256, setExpectedSha256] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [runningSlug, setRunningSlug] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const beginEdit = (playbook: BotPlaybook) => {
    setEditingSlug(playbook.slug);
    setSlugInput(playbook.slug);
    setTitleInput(playbook.title);
    setDescriptionInput(playbook.description ?? "");
    setContentInput(playbook.content);
    setExpectedSha256(playbook.sha256);
    setErrorMessage(null);
  };

  const resetForm = () => {
    setEditingSlug(null);
    setSlugInput("");
    setTitleInput("");
    setDescriptionInput("");
    setContentInput("");
    setExpectedSha256(null);
    setErrorMessage(null);
  };

  const handleSave = async () => {
    const slug = normalizePlaybookSlug(editingSlug ?? (slugInput || titleInput));
    if (!canSave || saving || !slug || titleInput.trim().length === 0) return;
    setSaving(true);
    setErrorMessage(null);
    const trimmedDesc = descriptionInput.trim();
    const result = await savePlaybook({
      environmentId: props.environmentId,
      input: {
        botId: props.bot.id,
        slug,
        title: titleInput.trim(),
        description: trimmedDesc.length > 0 ? trimmedDesc : null,
        content: contentInput,
        ...(expectedSha256 ? { expectedSha256 } : {}),
      },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setErrorMessage(
          isBotConflictError(failure)
            ? gt("Playbook changed on the server. Refresh and try again.")
            : failure instanceof Error
              ? failure.message
              : gt("Failed to save playbook."),
        );
      }
      return;
    }
    resetForm();
  };

  const handleRunNow = async (playbook: BotPlaybook) => {
    if (isArchived || !canLaunch || runningSlug !== null) return;
    setRunningSlug(playbook.slug);
    setErrorMessage(null);
    const result = await launchThread({
      environmentId: props.environmentId,
      input: {
        botId: props.bot.id,
        title: playbook.title,
        playbookSlug: playbook.slug,
        prompt: gt("Run playbook {title}.", { title: playbook.title }),
        ...(props.bot.assignedProjectIds[0] ? { projectId: props.bot.assignedProjectIds[0] } : {}),
        ...(props.bot.mainThreadId ? { parentThreadId: props.bot.mainThreadId } : {}),
      },
    });
    setRunningSlug(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setErrorMessage(failure instanceof Error ? failure.message : gt("Failed to run playbook."));
      }
      return;
    }
    props.onOpenThread(result.value.threadId);
  };

  const handleDelete = (playbook: BotPlaybook) => {
    if (!canDelete || saving) return;
    Dialog.alert(
      gt("Delete playbook {title}?", { title: playbook.title }),
      gt("Routines referencing this playbook will no longer find it."),
      [
        { text: gt("Cancel"), style: "cancel" },
        {
          text: gt("Delete"),
          style: "destructive",
          onPress: async () => {
            setSaving(true);
            setErrorMessage(null);
            const result = await deletePlaybook({
              environmentId: props.environmentId,
              input: { botId: props.bot.id, slug: playbook.slug },
            });
            setSaving(false);
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const failure = squashAtomCommandFailure(result);
              setErrorMessage(
                failure instanceof Error ? failure.message : gt("Failed to delete playbook."),
              );
              return;
            }
            if (editingSlug === playbook.slug) resetForm();
          },
        },
      ],
    );
  };

  return (
    <View className="gap-4">
      {errorMessage ? <ErrorBanner message={errorMessage} /> : null}
      {playbooksQuery.error ? <ErrorBanner message={playbooksQuery.error} /> : null}

      <ListSection title={gt("Playbooks")}>
        {playbooksQuery.isPending && playbooks.length === 0 ? (
          <View className="items-center py-6">
            <AppActivityIndicator />
          </View>
        ) : playbooks.length === 0 ? (
          <View className="p-4">
            <Text textRole="footnote" className="text-foreground-muted">
              {gt("No playbooks yet. Create a reusable runbook below.")}
            </Text>
          </View>
        ) : (
          playbooks.map((playbook, index) => (
            <View
              key={playbook.slug}
              className={cn("gap-2.5 px-4 py-3", index > 0 && "border-t border-border")}
            >
              <Pressable onPress={() => beginEdit(playbook)} className="gap-0.5 active:opacity-70">
                <Text className="text-base font-t3-medium text-foreground">{playbook.title}</Text>
                <Text textRole="caption" className="text-foreground-muted">
                  {playbook.slug}
                  {playbook.description ? ` · ${playbook.description}` : ""}
                </Text>
              </Pressable>
              <View className="flex-row items-center gap-2">
                <Button
                  label={gt("Run now")}
                  icon="play"
                  tone="primary"
                  size="compact"
                  loading={runningSlug === playbook.slug}
                  disabled={isArchived || !canLaunch || runningSlug !== null}
                  onPress={() => void handleRunNow(playbook)}
                />
                <Button
                  label={gt("Edit")}
                  tone="secondary"
                  size="compact"
                  onPress={() => beginEdit(playbook)}
                />
                {canDelete ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt("Delete {title}", { title: playbook.title })}
                    hitSlop={8}
                    className="ml-auto p-1.5"
                    onPress={() => handleDelete(playbook)}
                  >
                    <SymbolView name="trash" size={16} tintColorClassName="accent-danger" />
                  </Pressable>
                ) : null}
              </View>
            </View>
          ))
        )}
      </ListSection>

      <ListSection title={editingSlug ? gt("Edit playbook") : gt("New playbook")}>
        <View className="gap-3 p-4">
          <TextInput
            value={titleInput}
            onChangeText={(next) => {
              setTitleInput(next);
              if (!editingSlug && slugInput.length === 0) {
                setSlugInput(normalizePlaybookSlug(next));
              }
            }}
            placeholder={gt("Playbook title")}
            className="rounded-xl border border-border bg-screen px-3.5 py-2.5 text-base text-foreground"
            placeholderTextColor="#888888"
          />
          <TextInput
            value={slugInput}
            onChangeText={setSlugInput}
            editable={editingSlug === null}
            placeholder={gt("playbook-slug")}
            autoCapitalize="none"
            autoCorrect={false}
            className="rounded-xl border border-border bg-screen px-3.5 py-2.5 text-base text-foreground"
            placeholderTextColor="#888888"
          />
          <TextInput
            value={descriptionInput}
            onChangeText={setDescriptionInput}
            placeholder={gt("Short description (optional)")}
            className="rounded-xl border border-border bg-screen px-3.5 py-2.5 text-base text-foreground"
            placeholderTextColor="#888888"
          />
          <TextInput
            value={contentInput}
            onChangeText={setContentInput}
            placeholder={gt("# Steps\n1. Check status\n2. Report findings")}
            multiline
            numberOfLines={6}
            className="min-h-[140px] rounded-xl border border-border bg-screen p-3 font-mono text-sm text-foreground"
            placeholderTextColor="#888888"
            textAlignVertical="top"
          />
          <View className="flex-row gap-2">
            <Button
              label={editingSlug ? gt("Save playbook") : gt("Create playbook")}
              tone="primary"
              size="compact"
              loading={saving}
              disabled={
                !canSave ||
                saving ||
                titleInput.trim().length === 0 ||
                normalizePlaybookSlug(editingSlug ?? (slugInput || titleInput)).length === 0
              }
              onPress={() => void handleSave()}
            />
            {editingSlug ? (
              <Button label={gt("Cancel")} tone="secondary" size="compact" onPress={resetForm} />
            ) : null}
          </View>
        </View>
      </ListSection>
    </View>
  );
}
