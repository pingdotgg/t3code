import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  BotId,
  BotInboxItem,
  BotInboxItemId,
  EnvironmentId,
  ProviderApprovalDecision,
  ThreadId,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { EmptyState } from "../../components/ui/EmptyState";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { cn } from "../../lib/cn";
import { botEnvironment } from "../../state/bots";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { BotAvatar } from "./BotAvatar";
import {
  BOT_DETAIL_SECTIONS,
  BOT_STATUS_LABELS,
  parseBotDetailRouteParams,
  resolveBotDisplayStatus,
  type BotDetailRouteParams,
  type BotDetailSection,
} from "./botsModel";
import { BotConnectedAppsSection } from "./sections/BotConnectedAppsSection";
import { BotHandoffsSection } from "./sections/BotHandoffsSection";
import { BotMemorySection } from "./sections/BotMemorySection";
import { BotPlaybooksSection } from "./sections/BotPlaybooksSection";
import { BotRoutinesSection } from "./sections/BotRoutinesSection";
import { BotSettingsSection } from "./sections/BotSettingsSection";
import { BotThreadsSection } from "./sections/BotThreadsSection";

export function BotDetailRouteScreen(props: {
  readonly route: { readonly params?: BotDetailRouteParams };
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const parsed = parseBotDetailRouteParams(props.route.params);

  if (parsed === null) {
    return (
      <View className="flex-1 bg-screen">
        <AppBar title={gt("Bot")} onBackToList={() => navigation.goBack()} />
        <ScreenContent surface="screen">
          <View className="flex-1 justify-center px-4">
            <EmptyState
              title={gt("Invalid bot link")}
              detail={gt("This bot link is missing an environment or bot identifier.")}
            />
          </View>
        </ScreenContent>
      </View>
    );
  }

  return (
    <BotDetailScreenContent
      key={`${parsed.environmentId}:${parsed.botId}`}
      environmentId={parsed.environmentId}
      botId={parsed.botId}
    />
  );
}

function BotDetailScreenContent(props: {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const { environmentId, botId } = props;

  const botQuery = useEnvironmentQuery(botEnvironment.get({ environmentId, input: { botId } }));
  const inboxQuery = useEnvironmentQuery(
    botEnvironment.inboxList({
      environmentId,
      input: { botId, status: "pending", limit: 25 },
    }),
  );

  const bot = botQuery.data?.bot ?? null;
  const pendingInbox = inboxQuery.data?.items ?? [];

  const canEnsureMain = useAtomValue(botEnvironment.ensureMainThread.permissionAtom(environmentId));
  const canUpdate = useAtomValue(botEnvironment.update.permissionAtom(environmentId));
  const canInboxRespond = useAtomValue(botEnvironment.inboxRespond.permissionAtom(environmentId));
  const canInboxDismiss = useAtomValue(botEnvironment.inboxDismiss.permissionAtom(environmentId));

  const ensureMainThread = useAtomCommand(botEnvironment.ensureMainThread);
  const respondInbox = useAtomCommand(botEnvironment.inboxRespond);
  const dismissInbox = useAtomCommand(botEnvironment.inboxDismiss);

  const [section, setSection] = useState<BotDetailSection>("threads");
  const [openingMain, setOpeningMain] = useState(false);
  const [busyInboxId, setBusyInboxId] = useState<BotInboxItemId | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const openThread = (threadId: ThreadId) => {
    selectDetail({
      name: "Thread",
      params: { environmentId: String(environmentId), threadId: String(threadId) },
    });
  };

  const handleOpenMainThread = async () => {
    if (!bot || openingMain) return;
    if (bot.mainThreadId) {
      openThread(bot.mainThreadId);
      return;
    }
    if (!canEnsureMain || bot.archivedAt !== null) return;
    setOpeningMain(true);
    setActionError(null);
    const result = await ensureMainThread({
      environmentId,
      input: { botId: bot.id },
    });
    setOpeningMain(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setActionError(
          failure instanceof Error ? failure.message : gt("Failed to open main thread."),
        );
      }
      return;
    }
    openThread(result.value.threadId);
  };

  const handleInboxDecision = async (item: BotInboxItem, decision: ProviderApprovalDecision) => {
    if (!canInboxRespond || busyInboxId !== null) return;
    setBusyInboxId(item.id);
    setActionError(null);
    const result = await respondInbox({
      environmentId,
      input: { botId, itemId: item.id, decision },
    });
    setBusyInboxId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setActionError(
        failure instanceof Error ? failure.message : gt("Failed to respond to inbox item."),
      );
    }
  };

  const handleInboxDismiss = async (item: BotInboxItem) => {
    if (!canInboxDismiss || busyInboxId !== null) return;
    setBusyInboxId(item.id);
    setActionError(null);
    const result = await dismissInbox({
      environmentId,
      input: { botId, itemId: item.id },
    });
    setBusyInboxId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setActionError(
        failure instanceof Error ? failure.message : gt("Failed to dismiss inbox item."),
      );
    }
  };

  const status = bot ? resolveBotDisplayStatus(bot) : null;

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={bot?.name ?? gt("Bot")}
        subtitle={bot ? `@${bot.handle}` : undefined}
        onBackToList={() => navigation.goBack()}
        optionsVersion={[bot?.name, bot?.handle]}
      />
      <ScreenContent surface="screen">
        <ScrollView
          className="flex-1 bg-screen"
          contentContainerClassName="gap-4 px-4 py-4 pb-12"
          keyboardShouldPersistTaps="handled"
        >
          {actionError ? <ErrorBanner message={actionError} /> : null}
          {botQuery.error ? <ErrorBanner message={botQuery.error} /> : null}

          {botQuery.isPending && !bot ? (
            <View className="items-center py-12">
              <AppActivityIndicator />
            </View>
          ) : !bot ? (
            <EmptyState
              title={gt("Bot unavailable")}
              detail={gt("This bot could not be loaded from the environment.")}
            />
          ) : (
            <>
              <View className="gap-3 rounded-2xl bg-grouped-card p-4">
                <View className="flex-row items-center gap-3">
                  <BotAvatar bot={bot} size={48} showStatusDot />
                  <View className="min-w-0 flex-1 gap-0.5">
                    <Text className="text-lg font-t3-bold text-foreground" numberOfLines={1}>
                      {bot.name}
                    </Text>
                    <Text textRole="footnote" className="text-foreground-muted" numberOfLines={1}>
                      {`@${bot.handle}`}
                      {status ? ` · ${messages(BOT_STATUS_LABELS[status])}` : ""}
                    </Text>
                  </View>
                </View>
                {bot.description ? (
                  <Text textRole="footnote" className="text-foreground-muted">
                    {bot.description}
                  </Text>
                ) : null}
                <View className="flex-row flex-wrap gap-2">
                  <Button
                    label={gt("Main thread")}
                    icon="text.bubble"
                    tone="primary"
                    size="compact"
                    loading={openingMain}
                    disabled={
                      openingMain ||
                      (!bot.mainThreadId && (!canEnsureMain || bot.archivedAt !== null))
                    }
                    onPress={() => void handleOpenMainThread()}
                  />
                  <Button
                    label={gt("Edit bot")}
                    icon="pencil"
                    tone="secondary"
                    size="compact"
                    disabled={!canUpdate}
                    onPress={() =>
                      navigation.dispatch(
                        StackActions.push("BotEditor", {
                          environmentId: String(environmentId),
                          botId: String(bot.id),
                        }),
                      )
                    }
                  />
                </View>
              </View>

              {pendingInbox.length > 0 ? (
                <ListSection
                  title={gt("Pending inbox ({count})", { count: String(pendingInbox.length) })}
                >
                  {pendingInbox.map((item, index) => {
                    const busy = busyInboxId === item.id;
                    return (
                      <View
                        key={item.id}
                        className={cn("gap-2 px-4 py-3", index > 0 && "border-t border-border")}
                      >
                        <Text className="text-base font-t3-medium text-foreground">
                          {item.title}
                        </Text>
                        {item.summary ? (
                          <Text textRole="footnote" className="text-foreground-muted">
                            {item.summary}
                          </Text>
                        ) : null}
                        <View className="flex-row flex-wrap gap-2 pt-0.5">
                          {item.kind === "permission_approval" ? (
                            <>
                              <Button
                                label={gt("Approve")}
                                tone="primary"
                                size="compact"
                                loading={busy}
                                disabled={!canInboxRespond || busyInboxId !== null}
                                onPress={() => void handleInboxDecision(item, "accept")}
                              />
                              <Button
                                label={gt("Decline")}
                                tone="danger"
                                size="compact"
                                disabled={!canInboxRespond || busyInboxId !== null}
                                onPress={() => void handleInboxDecision(item, "decline")}
                              />
                            </>
                          ) : null}
                          <Button
                            label={gt("Open thread")}
                            tone="secondary"
                            size="compact"
                            onPress={() => openThread(item.threadId)}
                          />
                          <Button
                            label={gt("Dismiss")}
                            tone="text"
                            size="compact"
                            disabled={!canInboxDismiss || busyInboxId !== null}
                            onPress={() => void handleInboxDismiss(item)}
                          />
                        </View>
                      </View>
                    );
                  })}
                </ListSection>
              ) : null}

              <View className="flex-row flex-wrap gap-2 py-0.5">
                {BOT_DETAIL_SECTIONS.map((tab) => (
                  <Chip
                    key={tab.id}
                    size="small"
                    label={messages(tab.label)}
                    selected={section === tab.id}
                    onPress={() => setSection(tab.id)}
                  />
                ))}
              </View>

              {section === "threads" ? (
                <BotThreadsSection
                  environmentId={environmentId}
                  bot={bot}
                  onOpenThread={openThread}
                />
              ) : section === "memory" ? (
                <BotMemorySection environmentId={environmentId} bot={bot} />
              ) : section === "playbooks" ? (
                <BotPlaybooksSection
                  environmentId={environmentId}
                  bot={bot}
                  onOpenThread={openThread}
                />
              ) : section === "routines" ? (
                <BotRoutinesSection
                  environmentId={environmentId}
                  bot={bot}
                  onOpenThread={openThread}
                />
              ) : section === "apps" ? (
                <BotConnectedAppsSection environmentId={environmentId} bot={bot} />
              ) : section === "handoffs" ? (
                <BotHandoffsSection
                  environmentId={environmentId}
                  bot={bot}
                  onOpenThread={openThread}
                />
              ) : (
                <BotSettingsSection
                  environmentId={environmentId}
                  bot={bot}
                  onDeleted={() => navigation.goBack()}
                />
              )}
            </>
          )}
        </ScrollView>
      </ScreenContent>
    </View>
  );
}
