import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { BotId, EnvironmentId, ProjectId, RuntimeMode } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, TextInput, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { cn } from "../../lib/cn";
import { botEnvironment } from "../../state/bots";
import { useProjects } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import {
  BOT_RUNTIME_MODE_OPTIONS,
  isValidBotHandle,
  parseBotEditorRouteParams,
  suggestBotHandle,
  type BotDetailRouteParams,
  type BotEditorRouteParams,
} from "./botsModel";

export function BotEditorRouteScreen(props: {
  readonly route: { readonly params?: BotEditorRouteParams };
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const parsed = parseBotEditorRouteParams(props.route.params);

  if (parsed === null || parsed.hasInvalidBotId) {
    return (
      <View className="flex-1 bg-screen">
        <AppBar title={gt("Bot")} onClose={() => navigation.goBack()} />
        <ScreenContent surface="screen">
          <View className="flex-1 justify-center px-4">
            <EmptyState
              title={gt("Invalid bot link")}
              detail={gt("This bot editor link is missing a valid environment or bot identifier.")}
            />
          </View>
        </ScreenContent>
      </View>
    );
  }

  return (
    <BotEditorScreenContent
      key={`${parsed.environmentId}:${parsed.botId ?? "new"}`}
      environmentId={parsed.environmentId}
      editingBotId={parsed.botId}
    />
  );
}

function BotEditorScreenContent(props: {
  readonly environmentId: EnvironmentId;
  readonly editingBotId: BotId | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const { environmentId, editingBotId } = props;

  const existingQuery = useEnvironmentQuery(
    editingBotId ? botEnvironment.get({ environmentId, input: { botId: editingBotId } }) : null,
  );
  const existingBot = existingQuery.data?.bot ?? null;

  const allProjects = useProjects();
  const environmentProjects = allProjects.filter(
    (project) => project.environmentId === environmentId,
  );

  const canCreate = useAtomValue(botEnvironment.create.permissionAtom(environmentId));
  const canUpdate = useAtomValue(botEnvironment.update.permissionAtom(environmentId));
  const canArchive = useAtomValue(botEnvironment.archive.permissionAtom(environmentId));
  const canRestore = useAtomValue(botEnvironment.restore.permissionAtom(environmentId));
  const canDelete = useAtomValue(botEnvironment.delete.permissionAtom(environmentId));

  const createBot = useAtomCommand(botEnvironment.create);
  const updateBot = useAtomCommand(botEnvironment.update);
  const archiveBot = useAtomCommand(botEnvironment.archive);
  const restoreBot = useAtomCommand(botEnvironment.restore);
  const deleteBot = useAtomCommand(botEnvironment.delete);

  const [initializedForBotId, setInitializedForBotId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [handle, setHandle] = useState("");
  const [handleTouched, setHandleTouched] = useState(false);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [rolePrompt, setRolePrompt] = useState("");
  const [runtimeMode, setRuntimeMode] = useState<"default" | RuntimeMode>("default");
  const [assignedProjectIds, setAssignedProjectIds] = useState<ReadonlyArray<ProjectId>>([]);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  if (existingBot && initializedForBotId !== existingBot.id) {
    setInitializedForBotId(existingBot.id);
    setName(existingBot.name);
    setHandle(existingBot.handle);
    setHandleTouched(true);
    setTitle(existingBot.title ?? "");
    setDescription(existingBot.description ?? "");
    setRolePrompt(existingBot.rolePrompt);
    setRuntimeMode(existingBot.defaultRuntimeMode ?? "default");
    setAssignedProjectIds([...existingBot.assignedProjectIds]);
  }

  const isEditing = editingBotId !== null;
  const effectiveHandle = handle.trim().toLowerCase();
  const handleValid = effectiveHandle.length === 0 || isValidBotHandle(effectiveHandle);
  const canSubmit =
    !submitting &&
    (isEditing ? canUpdate && existingBot !== null : canCreate) &&
    name.trim().length > 0 &&
    rolePrompt.trim().length > 0 &&
    (isEditing ? isValidBotHandle(effectiveHandle) : handleValid);

  const toggleProject = (projectId: ProjectId) => {
    setAssignedProjectIds((current) =>
      current.includes(projectId)
        ? current.filter((candidate) => candidate !== projectId)
        : [...current, projectId],
    );
  };

  const handleSave = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setErrorMessage(null);
    const trimmedName = name.trim();
    const trimmedTitle = title.trim();
    const trimmedDescription = description.trim();
    const trimmedPrompt = rolePrompt.trim();
    const resolvedRuntimeMode = runtimeMode === "default" ? null : runtimeMode;

    if (isEditing && editingBotId) {
      const result = await updateBot({
        environmentId,
        input: {
          botId: editingBotId,
          name: trimmedName,
          handle: effectiveHandle,
          title: trimmedTitle.length > 0 ? trimmedTitle : null,
          description: trimmedDescription.length > 0 ? trimmedDescription : null,
          rolePrompt: trimmedPrompt,
          defaultRuntimeMode: resolvedRuntimeMode,
          assignedProjectIds: [...assignedProjectIds],
        },
      });
      setSubmitting(false);
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          const failure = squashAtomCommandFailure(result);
          setErrorMessage(failure instanceof Error ? failure.message : gt("Failed to update bot."));
        }
        return;
      }
      navigation.goBack();
      return;
    }

    const result = await createBot({
      environmentId,
      input: {
        name: trimmedName,
        ...(effectiveHandle.length > 0 ? { handle: effectiveHandle } : {}),
        ...(trimmedTitle.length > 0 ? { title: trimmedTitle } : {}),
        ...(trimmedDescription.length > 0 ? { description: trimmedDescription } : {}),
        rolePrompt: trimmedPrompt,
        defaultRuntimeMode: resolvedRuntimeMode,
        assignedProjectIds: [...assignedProjectIds],
      },
    });
    setSubmitting(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setErrorMessage(failure instanceof Error ? failure.message : gt("Failed to create bot."));
      }
      return;
    }
    navigation.goBack();
    selectDetail({
      name: "BotDetail",
      params: { environmentId: String(environmentId), botId: String(result.value.bot.id) },
    });
  };

  const handleToggleArchive = async () => {
    if (!existingBot || submitting) return;
    setSubmitting(true);
    setErrorMessage(null);
    const isArchived = existingBot.archivedAt !== null;
    const result = isArchived
      ? await restoreBot({ environmentId, input: { botId: existingBot.id } })
      : await archiveBot({ environmentId, input: { botId: existingBot.id } });
    setSubmitting(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setErrorMessage(
        failure instanceof Error
          ? failure.message
          : isArchived
            ? gt("Failed to restore bot.")
            : gt("Failed to archive bot."),
      );
      return;
    }
    navigation.goBack();
  };

  const exitAfterDelete = (deletedBotId: BotId) => {
    const state = navigation.getState();
    const beneath = state && state.index >= 1 ? state.routes[state.index - 1] : undefined;
    const beneathParams = beneath?.params as BotDetailRouteParams | undefined;
    if (
      beneath?.name === "BotDetail" &&
      String(beneathParams?.botId ?? "") === String(deletedBotId) &&
      state &&
      state.index >= 2
    ) {
      navigation.dispatch(StackActions.pop(2));
      return;
    }
    navigation.goBack();
  };

  const handleConfirmDelete = () => {
    if (!existingBot || !canDelete || submitting) return;
    Dialog.alert(
      gt("Delete {name}?", { name: existingBot.name }),
      gt("This removes the bot, its memory files, playbooks, and routines permanently."),
      [
        { text: gt("Cancel"), style: "cancel" },
        {
          text: gt("Delete"),
          style: "destructive",
          onPress: async () => {
            setSubmitting(true);
            setErrorMessage(null);
            const result = await deleteBot({ environmentId, input: { botId: existingBot.id } });
            setSubmitting(false);
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const failure = squashAtomCommandFailure(result);
              setErrorMessage(
                failure instanceof Error ? failure.message : gt("Failed to delete bot."),
              );
              return;
            }
            exitAfterDelete(existingBot.id);
          },
        },
      ],
    );
  };

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={isEditing ? gt("Edit bot") : gt("New bot")}
        onClose={() => navigation.goBack()}
        optionsVersion={[isEditing, existingBot?.name]}
      />
      <ScreenContent surface="screen">
        <ScrollView
          className="flex-1 bg-screen"
          contentContainerClassName="gap-5 px-4 py-4 pb-12"
          keyboardShouldPersistTaps="handled"
        >
          {isEditing && existingQuery.isPending && !existingBot ? (
            <View className="items-center py-12">
              <AppActivityIndicator />
            </View>
          ) : isEditing && !existingBot ? (
            <>
              {existingQuery.error ? <ErrorBanner message={existingQuery.error} /> : null}
              <EmptyState
                title={gt("Bot unavailable")}
                detail={gt("This bot could not be loaded from the environment.")}
              />
            </>
          ) : (
            <>
              {errorMessage ? <ErrorBanner message={errorMessage} /> : null}
              {existingQuery.error ? <ErrorBanner message={existingQuery.error} /> : null}

              <ListSection title={gt("Identity")}>
                <View className="gap-3 p-4">
                  <View className="gap-1.5">
                    <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                      {gt("Name")}
                    </Text>
                    <TextInput
                      value={name}
                      onChangeText={(next) => {
                        setName(next);
                        if (!handleTouched && !isEditing) {
                          setHandle(suggestBotHandle(next));
                        }
                      }}
                      placeholder={gt("Release shepherd")}
                      className="rounded-xl border border-border bg-screen px-3.5 py-2.5 text-base text-foreground"
                      placeholderTextColor="#888888"
                      autoCapitalize="words"
                    />
                  </View>

                  <View className="gap-1.5">
                    <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                      {gt("Handle")}
                    </Text>
                    <View className="flex-row items-center rounded-xl border border-border bg-screen px-3.5">
                      <Text className="text-base text-foreground-muted">@</Text>
                      <TextInput
                        value={handle}
                        onChangeText={(next) => {
                          setHandleTouched(true);
                          setHandle(next.replace(/^@+/, ""));
                        }}
                        placeholder={gt("release-shepherd")}
                        className="flex-1 py-2.5 pl-1 text-base text-foreground"
                        placeholderTextColor="#888888"
                        autoCapitalize="none"
                        autoCorrect={false}
                      />
                    </View>
                    {!handleValid ? (
                      <Text textRole="caption" className="text-danger">
                        {gt("Use lowercase letters, numbers, hyphens, or underscores.")}
                      </Text>
                    ) : null}
                  </View>

                  <View className="gap-1.5">
                    <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                      {gt("Title (optional)")}
                    </Text>
                    <TextInput
                      value={title}
                      onChangeText={setTitle}
                      placeholder={gt("CI & release automation specialist")}
                      className="rounded-xl border border-border bg-screen px-3.5 py-2.5 text-base text-foreground"
                      placeholderTextColor="#888888"
                    />
                  </View>

                  <View className="gap-1.5">
                    <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                      {gt("Description (optional)")}
                    </Text>
                    <TextInput
                      value={description}
                      onChangeText={setDescription}
                      placeholder={gt(
                        "Monitors builds, triages failures, and drafts release notes.",
                      )}
                      multiline
                      numberOfLines={2}
                      className="min-h-[64px] rounded-xl border border-border bg-screen px-3.5 py-2.5 text-base text-foreground"
                      placeholderTextColor="#888888"
                      textAlignVertical="top"
                    />
                  </View>
                </View>
              </ListSection>

              <ListSection title={gt("Role & runtime")}>
                <View className="gap-3 p-4">
                  <View className="gap-1.5">
                    <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                      {gt("Role prompt")}
                    </Text>
                    <TextInput
                      value={rolePrompt}
                      onChangeText={setRolePrompt}
                      placeholder={gt(
                        "Describe this bot's responsibilities, tone, and guardrails.",
                      )}
                      multiline
                      numberOfLines={5}
                      className="min-h-[120px] rounded-xl border border-border bg-screen px-3.5 py-2.5 text-base text-foreground"
                      placeholderTextColor="#888888"
                      textAlignVertical="top"
                    />
                  </View>

                  <View className="gap-1.5">
                    <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                      {gt("Default runtime mode")}
                    </Text>
                    <SegmentedControl
                      options={BOT_RUNTIME_MODE_OPTIONS.map((option) => ({
                        value: option.value,
                        label: messages(option.label),
                      }))}
                      selected={runtimeMode}
                      onSelect={setRuntimeMode}
                      size="compact"
                    />
                  </View>
                </View>
              </ListSection>

              <ListSection
                title={gt("Assigned projects")}
                footer={gt("Bots can launch and manage threads across any assigned project.")}
              >
                {environmentProjects.length === 0 ? (
                  <View className="p-4">
                    <Text textRole="footnote" className="text-foreground-muted">
                      {gt("No projects found in this environment.")}
                    </Text>
                  </View>
                ) : (
                  environmentProjects.map((project, index) => {
                    const selected = assignedProjectIds.includes(project.id);
                    return (
                      <Pressable
                        key={project.id}
                        accessibilityRole="checkbox"
                        accessibilityState={{ checked: selected }}
                        onPress={() => toggleProject(project.id)}
                        className={cn(
                          "flex-row items-center justify-between gap-3 px-4 py-3 active:opacity-70",
                          index > 0 && "border-t border-border",
                        )}
                      >
                        <View className="min-w-0 flex-1">
                          <Text
                            className="text-base font-t3-medium text-foreground"
                            numberOfLines={1}
                          >
                            {project.title}
                          </Text>
                          <Text
                            textRole="caption"
                            className="text-foreground-muted"
                            numberOfLines={1}
                          >
                            {project.workspaceRoot}
                          </Text>
                        </View>
                        <SymbolView
                          name={selected ? "checkmark.circle.fill" : "circle"}
                          size={20}
                          tintColorClassName={selected ? "accent-primary" : "accent-icon-subtle"}
                        />
                      </Pressable>
                    );
                  })
                )}
              </ListSection>

              <Button
                label={isEditing ? gt("Save changes") : gt("Create bot")}
                tone="primary"
                fullWidth
                loading={submitting}
                disabled={!canSubmit}
                onPress={() => void handleSave()}
              />

              {isEditing && existingBot ? (
                <View className="gap-2.5 pt-2">
                  <Button
                    label={existingBot.archivedAt !== null ? gt("Restore bot") : gt("Archive bot")}
                    tone="secondary"
                    fullWidth
                    disabled={
                      submitting || (existingBot.archivedAt !== null ? !canRestore : !canArchive)
                    }
                    onPress={() => void handleToggleArchive()}
                  />
                  <Button
                    label={gt("Delete bot")}
                    tone="danger"
                    fullWidth
                    disabled={submitting || !canDelete}
                    onPress={handleConfirmDelete}
                  />
                </View>
              ) : null}
            </>
          )}
        </ScrollView>
      </ScreenContent>
    </View>
  );
}
