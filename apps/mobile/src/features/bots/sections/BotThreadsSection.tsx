import { useAtomValue } from "@effect/atom-react";
import { groupBotNestedThreads } from "@t3tools/client-runtime/state/bots";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { BotWithLiveState, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, TextInput, View } from "react-native";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { Chip } from "../../../components/ui/Chip";
import { ErrorBanner } from "../../../components/ui/ErrorBanner";
import { ListSection } from "../../../components/ui/ListSection";
import { cn } from "../../../lib/cn";
import { botEnvironment } from "../../../state/bots";
import { useProjects } from "../../../state/entities";
import { useEnvironmentQuery } from "../../../state/query";
import { steadyNavigationThreadShellsAtom } from "../../../state/threads";
import { useAtomCommand } from "../../../state/use-atom-command";

export function BotThreadsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotWithLiveState;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const threadsQuery = useEnvironmentQuery(
    botEnvironment.threadsList({
      environmentId: props.environmentId,
      input: { botId: props.bot.id, limit: 100 },
    }),
  );
  const allShells = useAtomValue(steadyNavigationThreadShellsAtom);
  const environmentShells = allShells.filter(
    (shell) => shell.environmentId === props.environmentId,
  );
  const allProjects = useProjects();
  const availableProjects = allProjects.filter(
    (project) =>
      project.environmentId === props.environmentId &&
      (props.bot.assignedProjectIds.length === 0 ||
        props.bot.assignedProjectIds.includes(project.id)),
  );

  const isArchived = props.bot.archivedAt !== null;
  const canLaunch = useAtomValue(botEnvironment.threadsLaunch.permissionAtom(props.environmentId));
  const launchThread = useAtomCommand(botEnvironment.threadsLaunch);

  const [selectedProjectId, setSelectedProjectId] = useState<ProjectId | null>(
    () => availableProjects[0]?.id ?? null,
  );
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [launching, setLaunching] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const grouped = groupBotNestedThreads(
    props.bot,
    threadsQuery.data?.threads ?? [],
    environmentShells,
  );

  const activeProjectId =
    selectedProjectId && availableProjects.some((p) => p.id === selectedProjectId)
      ? selectedProjectId
      : (availableProjects[0]?.id ?? null);

  const handleLaunch = async () => {
    if (isArchived || !canLaunch || launching) return;
    setLaunching(true);
    setErrorMessage(null);
    const trimmedTitle = title.trim();
    const trimmedPrompt = prompt.trim();
    const result = await launchThread({
      environmentId: props.environmentId,
      input: {
        botId: props.bot.id,
        ...(activeProjectId ? { projectId: activeProjectId } : {}),
        ...(trimmedTitle.length > 0 ? { title: trimmedTitle } : {}),
        ...(trimmedPrompt.length > 0 ? { prompt: trimmedPrompt } : {}),
        ...(props.bot.mainThreadId ? { parentThreadId: props.bot.mainThreadId } : {}),
      },
    });
    setLaunching(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setErrorMessage(
          failure instanceof Error ? failure.message : gt("Failed to launch thread."),
        );
      }
      return;
    }
    setTitle("");
    setPrompt("");
    props.onOpenThread(result.value.threadId);
  };

  return (
    <View className="gap-4">
      {errorMessage ? <ErrorBanner message={errorMessage} /> : null}
      {threadsQuery.error ? <ErrorBanner message={threadsQuery.error} /> : null}

      <ListSection title={gt("Launch thread")}>
        <View className="gap-3 p-4">
          {availableProjects.length > 0 ? (
            <View className="flex-row flex-wrap gap-2">
              {availableProjects.map((project) => (
                <Chip
                  key={project.id}
                  size="small"
                  label={project.title}
                  selected={activeProjectId === project.id}
                  onPress={() => setSelectedProjectId(project.id)}
                />
              ))}
            </View>
          ) : null}
          <TextInput
            value={title}
            onChangeText={setTitle}
            placeholder={gt("Thread title (optional)")}
            className="rounded-xl border border-border bg-screen px-3.5 py-2.5 text-base text-foreground"
            placeholderTextColor="#888888"
          />
          <TextInput
            value={prompt}
            onChangeText={setPrompt}
            placeholder={gt("Give this bot a focused task…")}
            multiline
            numberOfLines={3}
            className="min-h-[76px] rounded-xl border border-border bg-screen px-3.5 py-2.5 text-base text-foreground"
            placeholderTextColor="#888888"
            textAlignVertical="top"
          />
          <Button
            label={gt("Launch thread")}
            icon="plus"
            tone="primary"
            size="compact"
            loading={launching}
            disabled={isArchived || !canLaunch || launching}
            onPress={() => void handleLaunch()}
          />
        </View>
      </ListSection>

      <ListSection title={gt("Nested threads")}>
        {threadsQuery.isPending && grouped.flatNestedThreads.length === 0 ? (
          <View className="items-center py-6">
            <AppActivityIndicator />
          </View>
        ) : grouped.flatNestedThreads.length === 0 ? (
          <View className="p-4">
            <Text textRole="footnote" className="text-foreground-muted">
              {gt("No nested threads yet. Launch one above or run a playbook.")}
            </Text>
          </View>
        ) : (
          grouped.flatNestedThreads.map((entry, index) => {
            const label =
              entry.thread?.title?.trim() ||
              gt("Thread {id}", { id: String(entry.threadId).slice(0, 8) });
            const indent = Math.max(0, Math.min(entry.depth - 1, 3)) * 14;
            return (
              <Pressable
                key={entry.threadId}
                accessibilityRole="button"
                onPress={() => props.onOpenThread(entry.threadId)}
                className={cn(
                  "flex-row items-center gap-3 px-4 py-3 active:opacity-70",
                  index > 0 && "border-t border-border",
                )}
              >
                <View style={{ paddingLeft: indent }} className="min-w-0 flex-1 gap-0.5">
                  <Text className="text-base font-t3-medium text-foreground" numberOfLines={1}>
                    {label}
                  </Text>
                  <Text textRole="caption" className="text-foreground-muted">
                    {entry.origin}
                  </Text>
                </View>
                <SymbolView
                  name="chevron.right"
                  size={14}
                  tintColorClassName="accent-icon-subtle"
                />
              </Pressable>
            );
          })
        )}
      </ListSection>
    </View>
  );
}
