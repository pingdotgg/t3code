import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { useAtomValue } from "@effect/atom-react";
import {
  botActivityLabel,
  botFailure,
  botKillSwitchRows,
  botKillSwitchSettled,
  botRunState,
} from "@t3tools/client-runtime/state/bots";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { Bot, BotKillSwitchResult } from "@t3tools/contracts/bots";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, type Msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, type TextInputRef, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { KeyboardInset } from "../../ui/KeyboardInset.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ConfirmRow, ToggleRow } from "../settings/controls.tsx";
import { botsEnvironment } from "../messaging/messagingState.ts";

const SYSTEM_LABELS: Readonly<Record<string, string | Msg>> = {
  worker: msg({ context: "kill switch system" })`Bot worker`,
  slack: msg({ context: "kill switch system" })`Slack`,
  trusphereClient: msg({ context: "kill switch system" })`TruSphere access`,
  lendingAndGrants: msg({ context: "kill switch system" })`Lent access and grants`,
  externalKeys: msg({ context: "kill switch system" })`External keys`,
  gcpComputer: msg({ context: "kill switch system, the bot's cloud computer" })`Computer`,
  activeCodingRuns: msg({ context: "kill switch system" })`Coding runs`,
  botDisabled: msg({ context: "kill switch step" })`Bot turned off`,
  routinesPaused: msg({ context: "kill switch step" })`Routines paused`,
  slackRevoked: msg({ context: "kill switch step" })`Slack access revoked`,
  trusphereDisabled: msg({ context: "kill switch step" })`TruSphere access turned off`,
};

function systemLabel(system: string, m: ReturnType<typeof useMessages>): string {
  const label = SYSTEM_LABELS[system];
  return label === undefined ? system : m(label);
}

const STATUS_LABELS = {
  pending: msg({ context: "kill switch system status" })`Working…`,
  confirmed: msg({ context: "kill switch system status" })`Done`,
  failed: msg({ context: "kill switch system status" })`Failed`,
  not_applicable: msg({ context: "kill switch system status, nothing to stop there" })`Not used`,
} as const;

export function BotDetailScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["BotDetail"];
  const list = AsyncResult.getOrElse(
    useAtomValue(botsEnvironment.list({ environmentId: params.environmentId, input: {} })),
    () => null,
  );
  const bot = list?.bots.find((candidate) => candidate.id === params.botId);
  return (
    <>
      <NavigationBar
        title={{ text: params.page === "raw" ? m(msg`Raw log`) : (bot?.name ?? m(msg("Bot"))) }}
        {...(params.page === "chat"
          ? {
              actions: {
                items: [{ id: "settings", title: m(msg`Bot settings`), systemImage: "gearshape" }],
                onSelect: () =>
                  navigation.push("BotDetail", {
                    environmentId: params.environmentId,
                    botId: params.botId,
                  }),
              },
            }
          : {})}
      />
      {bot === undefined ? null : params.page === "chat" ? (
        <NewChat environmentId={params.environmentId} bot={bot} />
      ) : (
        <BotDetail raw={params.page === "raw"} environmentId={params.environmentId} bot={bot} />
      )}
    </>
  );
}

function focusOnMount(input: TextInputRef | null) {
  input?.focus();
}

function NewChat(props: { readonly environmentId: EnvironmentId; readonly bot: Bot }) {
  const { environmentId, bot } = props;
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const [draft, setDraft] = useState("");
  const bottom = useBottomInset();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const on = botRunState(bot) === "on";
  const openThread = (threadId: NonNullable<Bot["latestThreadId"]>) =>
    navigation.replace("Thread", {
      environmentId,
      threadId,
      title: bot.name,
      subtitle: "",
      botId: bot.id,
    });

  const send = async () => {
    if (busy || !on || !draft.trim()) return;
    setBusy(true);
    setFailure(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      botsEnvironment.message,
      { environmentId, input: { botId: bot.id, text: draft.trim() } },
      { reportFailure: false },
    );
    setBusy(false);
    if (result._tag === "Failure") {
      setFailure(botFailure(Cause.squash(result.cause)) ?? m(msg("Couldn't reach the bot.")));
      return;
    }
    setDraft("");

    if (navigation.isFocused()) openThread(result.value.threadId);
  };

  return (
    <KeyboardInset anchorsToEnd layout={{ flex: 1 }}>
      <View layout={{ flex: 1 }} />
      <View layout={{ gap: 8, paddingHorizontal: 12, paddingBottom: 12 + bottom }}>
        <View
          layout={{ flexDirection: "row", alignItems: "center", gap: 8, padding: 12 }}
          style={{ background: theme.groupedCard, cornerRadius: 20 }}
        >
          <TextInput
            ref={on ? focusOnMount : null}
            multiline
            placeholder={
              on ? m(msg`Message ${{ name: bot.name }}`) : m(msg("Turn the bot on to chat"))
            }
            onTextChanged={(change) => setDraft(change.text)}
            layout={{ flex: 1, minHeight: 40 }}
          />
          <Button
            compact
            tone="primary"
            label={m(msg("Send"))}
            disabled={busy || !on || draft.trim().length === 0}
            onPress={() => void send()}
          />
        </View>
        {failure === null ? null : (
          <Text fontSize={14} color={theme.danger} numberOfLines={0}>
            {failure}
          </Text>
        )}
      </View>
    </KeyboardInset>
  );
}

function BotDetail(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly raw: boolean;
}) {
  const { bot, environmentId } = props;
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const on = botRunState(bot) === "on";
  const routines = AsyncResult.getOrElse(
    useAtomValue(botsEnvironment.routines({ environmentId, input: { botId: bot.id } })),
    () => null,
  );
  const audit = AsyncResult.getOrElse(
    useAtomValue(botsEnvironment.auditList({ environmentId, input: { botId: bot.id, limit: 20 } })),
    () => null,
  );

  if (props.raw)
    return (
      <ScrollPage paddingHorizontal={16} paddingBottom={48}>
        <GroupedSection title={m(msg`Raw log`)}>
          {audit?.entries.map((entry) => (
            <GroupedRow
              key={entry.id}
              title={`${entry.kind} · ${entry.outcome}`}
              subtitle={`${entry.subject} · ${formatRelativeTimeLabel(entry.at, m)}`}
            />
          ))}
        </GroupedSection>
      </ScrollPage>
    );
  return (
    <ScrollPage gap={20} paddingTop={12} paddingBottom={48} paddingHorizontal={16}>
      <GroupedSection key="state">
        <ToggleRow
          title={on ? m(msg("On")) : m(msg("Off"))}
          description={`${bot.kind === "team" ? m(msg("Team bot")) : m(msg("Personal bot"))} · ${bot.owner}`}
          value={bot.enabled}
          onChange={(enabled) =>
            void runAtomCommand(
              appAtomRegistry,
              botsEnvironment.setEnabled,
              { environmentId, input: { id: bot.id, enabled } },
              { reportFailure: true },
            )
          }
        />
      </GroupedSection>
      {routines === null ? null : (
        <GroupedSection
          key="routines"
          title={m(msg("Routines"))}
          footer={m(msg`Spent today: $${{ spent: routines.spentTodayUsd.toFixed(2) }}`)}
        >
          {routines.routines.length === 0 ? (
            <GroupedRow title={m(msg("This bot has no routines."))} />
          ) : (
            routines.routines.map((routine) => (
              <GroupedRow
                key={routine.taskId}
                title={routine.title}
                subtitle={
                  routine.pause !== null
                    ? m(msg("Paused"))
                    : !routine.enabled
                      ? m(msg("Off"))
                      : routine.health === "ok"
                        ? m(msg("Healthy"))
                        : m(msg("Needs attention"))
                }
              />
            ))
          )}
        </GroupedSection>
      )}
      <KillSwitch key="kill" environmentId={environmentId} bot={bot} />
      {audit === null || audit.entries.length === 0 ? null : (
        <GroupedSection key="audit" title={m(msg("Recent activity"))}>
          {audit.entries.map((entry) => (
            <GroupedRow
              key={entry.id}
              title={botActivityLabel(entry, m)}
              subtitle={formatRelativeTimeLabel(entry.at, m)}
            />
          ))}
          <GroupedRow
            title={m(msg`Show raw log`)}
            chevron
            onPress={() =>
              navigation.push("BotDetail", { environmentId, botId: bot.id, page: "raw" })
            }
          />
        </GroupedSection>
      )}
    </ScrollPage>
  );
}

function KillSwitch(props: { readonly environmentId: EnvironmentId; readonly bot: Bot }) {
  const m = useMessages();
  const theme = useTheme();
  const [reason, setReason] = useState("");
  const [result, setResult] = useState<BotKillSwitchResult | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const rows = result === null ? [] : botKillSwitchRows(result);

  const run = async () => {
    setFailure(null);
    const outcome = await runAtomCommand(
      appAtomRegistry,
      botsEnvironment.killSwitch,
      { environmentId: props.environmentId, input: { botId: props.bot.id, reason: reason.trim() } },
      { reportFailure: false },
    );
    if (outcome._tag === "Success") setResult(outcome.value);
    else
      setFailure(botFailure(Cause.squash(outcome.cause)) ?? m(msg("The kill switch didn't run.")));
  };

  return (
    <View layout={{ gap: 8 }}>
      <GroupedSection
        title={m(msg("Kill switch"))}
        footer={m(
          msg(
            "Turns the bot off, pauses its routines, and revokes its Slack and TruSphere access. Turning it back on doesn't restore Slack; that needs a fresh install.",
          ),
        )}
      >
        {result === null ? (
          <>
            <View layout={{ paddingLeft: 18, paddingRight: 18 }}>
              <TextInput
                placeholder={m(msg("Why are you stopping this bot?"))}
                onTextChanged={(change) => setReason(change.text)}
                layout={{ height: 48 }}
              />
            </View>
            <ConfirmRow
              icon="stop.fill"
              title={m(msg("Stop everywhere"))}
              confirmTitle={m(msg("Tap again to stop the bot everywhere"))}
              destructive
              disabled={reason.trim().length === 0}
              onConfirm={() => void run()}
            />
          </>
        ) : (
          rows.map((row) => (
            <GroupedRow
              key={row.system}
              title={systemLabel(row.system, m)}
              detail={m(STATUS_LABELS[row.status])}
              {...(row.status === "failed" ? { tint: theme.danger } : {})}
            />
          ))
        )}
      </GroupedSection>
      {result !== null && !botKillSwitchSettled(rows) && rows.some((row) => row.retryable) ? (
        <Button compact label={m(msg("Retry failed steps"))} onPress={() => void run()} />
      ) : null}
      {failure === null ? null : (
        <Text fontSize={14} color={theme.danger} numberOfLines={0}>
          {failure}
        </Text>
      )}
    </View>
  );
}
