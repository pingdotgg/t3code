import {
  botActivityLabel,
  botFailure,
  botKillSwitchRows,
  botKillSwitchSettled,
  botRunState,
  type BotKillSwitchRow,
} from "@t3tools/client-runtime/state/bots";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type Bot,
  type BotKillSwitchResult,
  type BotRoutineSummary,
} from "@t3tools/contracts/bots";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenEmptyState } from "../../components/ui/ScreenEmptyState";
import { NativeSwitch } from "../../components/ui/NativeSwitch";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { cn } from "../../lib/cn";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { botsEnvironment } from "./botsState";

export type BotDetailParams = {
  readonly environmentId: string;
  readonly botId: string;
  readonly raw?: boolean;
};

const KILL_SWITCH_SYSTEM_LABELS: Readonly<Record<string, string | Msg>> = {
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

const KILL_SWITCH_STATUS: Readonly<Record<BotKillSwitchRow["status"], string | Msg>> = {
  pending: msg({ context: "kill switch system status" })`Working…`,
  confirmed: msg({ context: "kill switch system status" })`Done`,
  failed: msg({ context: "kill switch system status" })`Failed`,
  not_applicable: msg({ context: "kill switch system status, nothing to stop there" })`Not used`,
};

export function BotDetailRouteScreen({ route }: StaticScreenProps<BotDetailParams>) {
  const gt = useGT();
  const navigation = useNavigation();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const list = useEnvironmentQuery(botsEnvironment.list({ environmentId, input: {} }));
  const bot = list.data?.bots.find((candidate) => candidate.id === route.params.botId);
  if (bot === undefined) {
    return (
      <>
        <AppBar title={gt`Bot settings`} onBack={() => navigation.goBack()} />
        {list.data === null && list.error === null ? null : (
          <ScreenEmptyState
            title={gt`Bot not found`}
            detail={list.error ?? gt`It may have been deleted on its computer.`}
          />
        )}
      </>
    );
  }
  if (route.params.raw)
    return (
      <View className="flex-1 bg-screen">
        <AppBar title={gt`Raw log`} onBack={() => navigation.goBack()} />
        <ScreenScrollView contentInsetAdjustmentBehavior="automatic">
          <AuditLog raw environmentId={environmentId} bot={bot} />
        </ScreenScrollView>
      </View>
    );
  return <BotDetail environmentId={environmentId} bot={bot} />;
}

function BotDetail(props: { readonly environmentId: EnvironmentId; readonly bot: Bot }) {
  const { environmentId, bot } = props;
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const setEnabled = useAtomCommand(botsEnvironment.setEnabled, {
    label: "Bots",
    reportFailure: false,
  });
  const [failure, setFailure] = useState<string | null>(null);
  const navigation = useNavigation();
  const on = botRunState(bot) === "on";

  const toggle = async (enabled: boolean) => {
    const result = await setEnabled({ environmentId, input: { id: bot.id, enabled } });
    if (result._tag === "Failure")
      setFailure(botFailure(squashAtomCommandFailure(result)) ?? gt`Couldn't change the bot.`);
  };

  return (
    <View className="flex-1 bg-background">
      <AppBar title={bot.name} onBack={() => navigation.goBack()} />
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ paddingBottom: insets.bottom + 48 }}
      >
        <View className="gap-1 px-5 pb-4 pt-3">
          <View className="flex-row items-center justify-between">
            <Text
              className={cn(
                "font-t3-medium text-base",
                on ? "text-primary" : "text-foreground-muted",
              )}
            >
              {on ? gt`On` : gt`Off`}
            </Text>
            <NativeSwitch
              accessibilityLabel={
                on ? gt`Stop ${{ name: bot.name }}` : gt`Start ${{ name: bot.name }}`
              }
              value={bot.enabled}
              onValueChange={(enabled) => void toggle(enabled)}
            />
          </View>
          <Text className="text-sm text-foreground-muted">
            {bot.kind === "team" ? gt`Team bot` : gt`Personal bot`}
            {" · "}
            {gt`Owner: ${{ owner: bot.owner }}`}
          </Text>
        </View>

        {failure === null ? null : (
          <Text className="px-5 pb-3 text-sm text-danger-foreground">{failure}</Text>
        )}
        <Routines environmentId={environmentId} bot={bot} />
        <KillSwitch environmentId={environmentId} bot={bot} />
        <AuditLog environmentId={environmentId} bot={bot} />
      </ScreenScrollView>
    </View>
  );
}

function Section(props: { readonly title: string; readonly children: ReactNode }) {
  return (
    <View className="gap-1 pb-5">
      <Text className="px-5 pb-1 text-xs uppercase text-foreground-muted">{props.title}</Text>
      {props.children}
    </View>
  );
}

/** Read-only here: limits and edits stay on the computer, where the routine was written. */
function Routines(props: { readonly environmentId: EnvironmentId; readonly bot: Bot }) {
  const gt = useGT();
  const overview = useEnvironmentQuery(
    botsEnvironment.routines({
      environmentId: props.environmentId,
      input: { botId: props.bot.id },
    }),
  );
  const routines = overview.data?.routines ?? [];
  return (
    <Section title={gt`Routines`}>
      {overview.data ? (
        <Text className="px-5 pb-1 text-xs text-foreground-muted">
          {gt`Spent today: $${{ spent: overview.data.spentTodayUsd.toFixed(2) }}`}
        </Text>
      ) : null}
      {overview.error !== null ? (
        <Text className="px-5 text-sm text-danger-foreground">{overview.error}</Text>
      ) : overview.data === null ? null : routines.length === 0 ? (
        <Text className="px-5 text-sm text-foreground-muted">{gt`This bot has no routines.`}</Text>
      ) : (
        <>
          {routines.map((routine) => (
            <RoutineRow key={routine.taskId} routine={routine} />
          ))}
        </>
      )}
    </Section>
  );
}

function RoutineRow(props: { readonly routine: BotRoutineSummary }) {
  const { routine } = props;
  const gt = useGT();
  const state =
    routine.pause !== null
      ? gt`Paused`
      : !routine.enabled
        ? gt`Off`
        : routine.health === "ok"
          ? gt`Healthy`
          : routine.health === "degraded"
            ? gt`Degraded`
            : routine.health === "auth_failed"
              ? gt`Sign-in failed`
              : gt`Failing`;
  return (
    <View className="gap-0.5 border-b border-border-subtle px-5 py-2">
      <Text className="text-base text-foreground" numberOfLines={1}>
        {routine.title}
      </Text>
      <Text className="text-xs text-foreground-muted">
        {state}
        {routine.lastRun === null ? null : (
          <>
            {" · "}
            {gt`last run`} <RelativeTime timestamp={routine.lastRun.startedAt} />
          </>
        )}
      </Text>
    </View>
  );
}

function KillSwitch(props: { readonly environmentId: EnvironmentId; readonly bot: Bot }) {
  const gt = useGT();
  const m = useMessages();
  const killSwitch = useAtomCommand(botsEnvironment.killSwitch, {
    label: "Bots",
    reportFailure: false,
  });
  const [reason, setReason] = useState("");
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<BotKillSwitchResult | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const rows = result === null ? [] : botKillSwitchRows(result);

  const run = async () => {
    setRunning(true);
    setFailure(null);
    const outcome = await killSwitch({
      environmentId: props.environmentId,
      input: { botId: props.bot.id, reason: reason.trim() },
    });
    setRunning(false);
    if (outcome._tag === "Success") setResult(outcome.value);
    else
      setFailure(botFailure(squashAtomCommandFailure(outcome)) ?? gt`The kill switch didn't run.`);
  };

  const confirm = () =>
    Dialog.alert(
      gt`Stop ${{ name: props.bot.name }} everywhere?`,
      gt`This turns the bot off, pauses its routines, and revokes its Slack and TruSphere access. Turning it back on later doesn't restore Slack; that needs a fresh install.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        { text: gt`Stop everywhere`, style: "destructive", onPress: () => void run() },
      ],
    );

  return (
    <Section title={gt`Kill switch`}>
      {result === null ? (
        <View className="gap-2 px-5">
          <TextInput
            accessibilityLabel={gt`Why are you stopping this bot?`}
            className="min-h-10 rounded-xl border border-border-subtle px-3 py-2 text-base text-foreground"
            placeholder={gt`Why are you stopping this bot?`}
            value={reason}
            maxLength={500}
            onChangeText={setReason}
          />
          <View className="flex-row">
            <Button
              label={gt`Stop everywhere`}
              tone="danger"
              disabled={reason.trim().length === 0}
              loading={running}
              onPress={confirm}
            />
          </View>
        </View>
      ) : (
        <View className="gap-1">
          {rows.map((row) => (
            <View key={row.system} className="flex-row items-center justify-between px-5 py-1.5">
              <Text className="text-sm text-foreground">
                {KILL_SWITCH_SYSTEM_LABELS[row.system] === undefined
                  ? row.system
                  : m(KILL_SWITCH_SYSTEM_LABELS[row.system])}
              </Text>
              <Text
                className={cn(
                  "text-sm",
                  row.status === "failed" ? "text-danger-foreground" : "text-foreground-muted",
                )}
              >
                {m(KILL_SWITCH_STATUS[row.status])}
              </Text>
            </View>
          ))}
          {botKillSwitchSettled(rows) ? (
            <Text className="px-5 pt-1 text-sm text-foreground-muted">
              {gt`Stopped everywhere. Turn the bot back on above when you're ready.`}
            </Text>
          ) : rows.some((row) => row.retryable) ? (
            <View className="flex-row px-5 pt-1">
              <Button
                label={gt`Retry failed steps`}
                tone="secondary"
                loading={running}
                onPress={() => void run()}
              />
            </View>
          ) : null}
        </View>
      )}
      {failure === null ? null : (
        <Text className="px-5 pt-2 text-sm text-danger-foreground">{failure}</Text>
      )}
    </Section>
  );
}

function AuditLog(props: {
  readonly raw?: boolean;
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const audit = useEnvironmentQuery(
    botsEnvironment.auditList({
      environmentId: props.environmentId,
      input: { botId: props.bot.id, limit: 20 },
    }),
  );
  const entries = audit.data?.entries ?? [];
  if (audit.error)
    return <Text className="px-5 text-danger-foreground">{gt`Could not load activity`}</Text>;
  if (!audit.data) return null;
  return (
    <View style={{ paddingBottom: props.raw ? insets.bottom + 16 : 0 }}>
      <Section title={gt`Recent activity`}>
        {entries.length === 0 ? (
          <Text className="px-5 text-foreground-muted">{gt`No activity yet`}</Text>
        ) : null}
        {entries.map((entry) => (
          <View key={entry.id} className="flex-row gap-2 border-b border-border-subtle px-5 py-1.5">
            <Text className="w-20 text-xs text-foreground-muted">
              <RelativeTime timestamp={entry.at} />
            </Text>
            <Text className="min-w-0 flex-1 text-xs text-foreground" selectable={props.raw}>
              {props.raw
                ? `${entry.kind} · ${entry.subject} · ${entry.outcome}`
                : botActivityLabel(entry, m)}
            </Text>
          </View>
        ))}
        {!props.raw && entries.length > 0 ? (
          <View className="px-5 pt-2">
            <Button
              label={gt`Show raw log`}
              tone="secondary"
              onPress={() =>
                navigation.dispatch(
                  StackActions.push("BotDetail", {
                    environmentId: props.environmentId,
                    botId: props.bot.id,
                    raw: true,
                  }),
                )
              }
            />
          </View>
        ) : null}
      </Section>
    </View>
  );
}
