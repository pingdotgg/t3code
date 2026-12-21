import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { groupBotNestedThreads } from "@t3tools/client-runtime/state/bots";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { BotId, BotSummary, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { EmptyState } from "../../components/ui/EmptyState";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { cn } from "../../lib/cn";
import {
  botEnvironment,
  useBotsEnabledEnvironmentIds,
  useEnvironmentBots,
  useEnvironmentBotsPending,
} from "../../state/bots";
import { useEnvironmentQuery } from "../../state/query";
import { steadyNavigationThreadShellsAtom } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSavedRemoteConnections } from "../../state/use-remote-environment-registry";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { useWorkspaceTabs } from "../layout/workspace/WorkspaceTabsContext";
import { BotAvatar } from "./BotAvatar";
import {
  BOT_STATUS_LABELS,
  filterBotsList,
  findHatchBot,
  resolveBotDisplayStatus,
  scopedBotKey,
  type BotListFilter,
} from "./botsModel";

function BotRowNestedThreads(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotSummary;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const threadsQuery = useEnvironmentQuery(
    botEnvironment.threadsList({
      environmentId: props.environmentId,
      input: { botId: props.bot.id, limit: 25 },
    }),
  );
  const allShells = useAtomValue(steadyNavigationThreadShellsAtom);
  const environmentShells = allShells.filter(
    (shell) => shell.environmentId === props.environmentId,
  );
  const grouped = groupBotNestedThreads(
    props.bot,
    threadsQuery.data?.threads ?? [],
    environmentShells,
  );

  if (threadsQuery.isPending && grouped.flatNestedThreads.length === 0) {
    return (
      <View className="py-2 pl-12">
        <AppActivityIndicator />
      </View>
    );
  }
  if (grouped.flatNestedThreads.length === 0) {
    return (
      <View className="pb-2.5 pl-12 pr-3">
        <Text textRole="caption" className="text-foreground-muted">
          {gt`No nested threads yet.`}
        </Text>
      </View>
    );
  }

  return (
    <View className="gap-1 pb-2.5 pl-12 pr-3">
      {grouped.flatNestedThreads.map((entry) => {
        const title =
          entry.thread?.title?.trim() || gt`Thread ${{ id: String(entry.threadId).slice(0, 8) }}`;
        const indent = Math.max(0, Math.min(entry.depth - 1, 3)) * 10;
        return (
          <Pressable
            key={entry.threadId}
            accessibilityRole="button"
            onPress={() => props.onOpenThread(entry.threadId)}
            style={{ paddingLeft: indent }}
            className="flex-row items-center gap-2 rounded-lg py-1.5 active:opacity-70"
          >
            <SymbolView name="arrow.right" size={12} tintColorClassName="accent-icon-subtle" />
            <Text textRole="footnote" className="min-w-0 flex-1 text-foreground" numberOfLines={1}>
              {title}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function BotsListRouteScreen(props: {
  readonly sidebar?: boolean;
  readonly selectedBotKey?: string | null;
  readonly renderFrame?: (list: ReactNode) => ReactNode;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const workspace = useWorkspaceTabs();
  const enabledEnvironmentIds = useBotsEnabledEnvironmentIds();
  const { savedConnectionsById } = useSavedRemoteConnections();

  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState<EnvironmentId | null>(null);
  const [filter, setFilter] = useState<BotListFilter>("active");
  const [expandedBotIds, setExpandedBotIds] = useState<ReadonlySet<BotId>>(() => new Set());
  const [busyBotId, setBusyBotId] = useState<BotId | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const activeEnvironmentId =
    selectedEnvironmentId && enabledEnvironmentIds.includes(selectedEnvironmentId)
      ? selectedEnvironmentId
      : (enabledEnvironmentIds[0] ?? null);

  const allBots = useEnvironmentBots(activeEnvironmentId, { includeArchived: true });
  const botsPending = useEnvironmentBotsPending(activeEnvironmentId);
  const searchQuery = workspace?.state.tabs.bots.query ?? "";
  const visibleBots = filterBotsList(allBots, { filter, query: searchQuery });
  const hatchBot = findHatchBot(allBots);

  const canCreate = useAtomValue(botEnvironment.create.permissionAtom(activeEnvironmentId));
  const canEnsureMain = useAtomValue(
    botEnvironment.ensureMainThread.permissionAtom(activeEnvironmentId),
  );
  const canRestore = useAtomValue(botEnvironment.restore.permissionAtom(activeEnvironmentId));

  const ensureMainThread = useAtomCommand(botEnvironment.ensureMainThread);
  const restoreBot = useAtomCommand(botEnvironment.restore);

  const openThread = (environmentId: EnvironmentId, threadId: ThreadId) => {
    selectDetail({
      name: "Thread",
      params: { environmentId: String(environmentId), threadId: String(threadId) },
    });
  };

  const openBotDetail = (environmentId: EnvironmentId, botId: BotId) => {
    selectDetail({
      name: "BotDetail",
      params: { environmentId: String(environmentId), botId: String(botId) },
    });
  };

  const openBotEditor = (environmentId: EnvironmentId) => {
    navigation.dispatch(StackActions.push("BotEditor", { environmentId: String(environmentId) }));
  };

  const handleOpenBotChat = async (environmentId: EnvironmentId, bot: BotSummary) => {
    if (bot.mainThreadId) {
      openThread(environmentId, bot.mainThreadId);
      return;
    }
    if (!canEnsureMain || busyBotId !== null) return;
    setBusyBotId(bot.id);
    setErrorMessage(null);
    const result = await ensureMainThread({
      environmentId,
      input: { botId: bot.id },
    });
    setBusyBotId(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setErrorMessage(failure instanceof Error ? failure.message : gt`Failed to open bot chat.`);
      }
      return;
    }
    openThread(environmentId, result.value.threadId);
  };

  const handleHatch = async () => {
    if (!activeEnvironmentId) return;
    if (hatchBot) {
      await handleOpenBotChat(activeEnvironmentId, hatchBot);
      return;
    }
    openBotEditor(activeEnvironmentId);
  };

  const handleRestore = async (environmentId: EnvironmentId, bot: BotSummary) => {
    if (!canRestore || busyBotId !== null) return;
    setBusyBotId(bot.id);
    setErrorMessage(null);
    const result = await restoreBot({
      environmentId,
      input: { botId: bot.id },
    });
    setBusyBotId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setErrorMessage(failure instanceof Error ? failure.message : gt`Failed to restore bot.`);
    }
  };

  const toggleExpanded = (botId: BotId) => {
    setExpandedBotIds((current) => {
      const next = new Set(current);
      if (next.has(botId)) next.delete(botId);
      else next.add(botId);
      return next;
    });
  };

  const content = (
    <ScrollView
      className={props.sidebar ? "flex-1 bg-drawer" : "flex-1 bg-screen"}
      contentContainerStyle={{ paddingBottom: (workspace?.bottomClearance ?? 24) + 16 }}
      contentContainerClassName="gap-3 px-3.5 pt-3"
      keyboardShouldPersistTaps="handled"
    >
      {errorMessage ? <ErrorBanner message={errorMessage} /> : null}

      {activeEnvironmentId === null ? (
        <EmptyState
          title={gt`Bots unavailable`}
          detail={gt`Connect to an environment with Bots enabled to create and manage bots.`}
        />
      ) : (
        <>
          {enabledEnvironmentIds.length > 1 ? (
            <View className="flex-row flex-wrap gap-2">
              {enabledEnvironmentIds.map((envId) => (
                <Chip
                  key={envId}
                  size="small"
                  label={savedConnectionsById[envId]?.environmentLabel ?? String(envId)}
                  selected={activeEnvironmentId === envId}
                  onPress={() => setSelectedEnvironmentId(envId)}
                />
              ))}
            </View>
          ) : null}

          <View className="flex-row gap-2">
            <View className="flex-1">
              <Button
                label={gt`Hatch a bot`}
                icon="robot"
                tone="primary"
                size="compact"
                fullWidth
                loading={hatchBot !== null && busyBotId === hatchBot.id}
                disabled={
                  (hatchBot ? !canEnsureMain && !hatchBot.mainThreadId : !canCreate) ||
                  busyBotId !== null
                }
                onPress={() => void handleHatch()}
              />
            </View>
            <Button
              label={gt`New bot`}
              icon="plus"
              tone="secondary"
              size="compact"
              disabled={!canCreate}
              onPress={() => openBotEditor(activeEnvironmentId)}
            />
          </View>

          <SegmentedControl
            options={[
              { value: "active", label: gt`Active` },
              { value: "archived", label: gt`Archived` },
            ]}
            selected={filter}
            onSelect={setFilter}
            size="compact"
          />

          {botsPending ? (
            <View className="py-8">
              <AppActivityIndicator accessibilityLabel={gt`Loading bots`} />
            </View>
          ) : visibleBots.length === 0 ? (
            <EmptyState
              title={
                searchQuery.trim().length > 0
                  ? gt`No matching bots`
                  : filter === "archived"
                    ? gt`No archived bots`
                    : gt`No bots yet`
              }
              detail={
                filter === "archived"
                  ? gt`Archived bots appear here and can be restored anytime.`
                  : gt`Hatch a bot or create one manually to get started.`
              }
            />
          ) : (
            <View className="gap-2">
              {visibleBots.map((bot) => {
                const key = scopedBotKey(activeEnvironmentId, bot.id);
                const selected = props.selectedBotKey === key;
                const expanded = expandedBotIds.has(bot.id);
                const status = resolveBotDisplayStatus(bot);
                const attentionCount = bot.unreadCount;

                return (
                  <View
                    key={bot.id}
                    className={cn(
                      "overflow-hidden rounded-2xl border bg-grouped-card",
                      selected ? "border-primary" : "border-border",
                    )}
                  >
                    <View className="flex-row items-center gap-3 px-3.5 py-3">
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => openBotDetail(activeEnvironmentId, bot.id)}
                        className="min-w-0 flex-1 flex-row items-center gap-3 active:opacity-70"
                      >
                        <BotAvatar bot={bot} size={40} showStatusDot />
                        <View className="min-w-0 flex-1 gap-0.5">
                          <View className="flex-row items-center gap-1.5">
                            <Text
                              className="shrink text-base font-t3-semibold text-foreground"
                              numberOfLines={1}
                            >
                              {bot.name}
                            </Text>
                            {attentionCount > 0 ? (
                              <View className="rounded-full bg-primary px-1.5 py-0.5">
                                <Text
                                  textRole="caption"
                                  className="font-t3-bold text-primary-foreground"
                                >
                                  {String(attentionCount)}
                                </Text>
                              </View>
                            ) : null}
                            {bot.identityDrift ? (
                              <SymbolView
                                name="exclamationmark.triangle"
                                size={13}
                                tintColorClassName="accent-warning"
                              />
                            ) : null}
                          </View>
                          <Text
                            textRole="caption"
                            className="text-foreground-muted"
                            numberOfLines={1}
                          >
                            {`@${bot.handle} · ${messages(BOT_STATUS_LABELS[status])}`}
                          </Text>
                          {bot.description ? (
                            <Text
                              textRole="caption"
                              className="text-foreground-tertiary"
                              numberOfLines={1}
                            >
                              {bot.description}
                            </Text>
                          ) : null}
                        </View>
                      </Pressable>

                      <View className="flex-row items-center gap-1.5">
                        {bot.archivedAt !== null ? (
                          <Button
                            label={gt`Restore`}
                            tone="secondary"
                            size="compact"
                            loading={busyBotId === bot.id}
                            disabled={!canRestore || busyBotId !== null}
                            onPress={() => void handleRestore(activeEnvironmentId, bot)}
                          />
                        ) : (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={gt`Chat with ${{ name: bot.name }}`}
                            disabled={busyBotId !== null || (!bot.mainThreadId && !canEnsureMain)}
                            onPress={() => void handleOpenBotChat(activeEnvironmentId, bot)}
                            className="h-9 w-9 items-center justify-center rounded-full bg-subtle active:opacity-70"
                          >
                            {busyBotId === bot.id ? (
                              <AppActivityIndicator />
                            ) : (
                              <SymbolView
                                name="text.bubble"
                                size={16}
                                tintColorClassName="accent-foreground"
                              />
                            )}
                          </Pressable>
                        )}
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={
                            expanded
                              ? gt`Hide nested threads for ${{ name: bot.name }}`
                              : gt`Show nested threads for ${{ name: bot.name }}`
                          }
                          onPress={() => toggleExpanded(bot.id)}
                          className="h-9 w-9 items-center justify-center rounded-full active:opacity-70"
                        >
                          <SymbolView
                            name={expanded ? "chevron.up" : "chevron.down"}
                            size={14}
                            tintColorClassName="accent-icon-subtle"
                          />
                        </Pressable>
                      </View>
                    </View>

                    {expanded ? (
                      <BotRowNestedThreads
                        environmentId={activeEnvironmentId}
                        bot={bot}
                        onOpenThread={(threadId) => openThread(activeEnvironmentId, threadId)}
                      />
                    ) : null}
                  </View>
                );
              })}
            </View>
          )}
        </>
      )}
    </ScrollView>
  );

  return props.renderFrame ? props.renderFrame(content) : content;
}
