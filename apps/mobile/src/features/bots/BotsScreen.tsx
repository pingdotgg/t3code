import { botFailure, botRunState } from "@t3tools/client-runtime/state/bots";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { Bot } from "@t3tools/contracts/bots";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenEmptyState } from "../../components/ui/ScreenEmptyState";
import { NativeSwitch } from "../../components/ui/NativeSwitch";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { cn } from "../../lib/cn";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { TruSphereSignInButton } from "../cloud/TruSphereSignInButton";
import { useCloudAccount } from "../cloud/useCloudAccount";
import { openAccount } from "../layout/account-presentation";
import { botsEnvironment } from "./botsState";

/** The Bots tab: every bot on each connected server, with a switch to stop or start it. */
export function BotsScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { mode, isSignedIn } = useCloudAccount();
  const { environments, isReady } = useEnvironments();
  const connected = environments.filter(
    (environment) => environment.connection.phase === "connected",
  );
  if (isReady && connected.length === 0) {
    if (mode === "team-relay" && !isSignedIn) {
      return (
        <ScreenEmptyState
          title={gt`Sign in to see your bots`}
          detail={gt`Sign in with TruSphere to view your personal bots and team bots.`}
          action={<TruSphereSignInButton onPress={openAccount} />}
        />
      );
    }
    return (
      <ScreenEmptyState
        title={gt`No environment connected`}
        detail={gt`Connect an environment to see its bots.`}
      />
    );
  }
  return (
    <ScreenScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: insets.bottom + 96 }}
    >
      {connected.map((environment) => (
        <EnvironmentBots
          key={environment.environmentId}
          environmentId={environment.environmentId}
          label={connected.length > 1 ? environment.label : null}
        />
      ))}
    </ScreenScrollView>
  );
}

function EnvironmentBots(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
}) {
  const gt = useGT();
  const list = useEnvironmentQuery(
    botsEnvironment.list({ environmentId: props.environmentId, input: {} }),
  );
  if (list.data === null) {
    return list.error === null ? null : (
      <Text className="px-5 py-3 text-sm text-danger-foreground">
        {props.label === null ? list.error : `${props.label}: ${list.error}`}
      </Text>
    );
  }
  return (
    <View className="pb-2">
      {props.label === null ? null : (
        <Text className="px-5 pb-1 pt-3 text-xs uppercase text-foreground-muted">
          {props.label}
        </Text>
      )}
      {list.data.bots.length === 0 ? (
        <EmptyState
          variant="plain"
          title={gt`No bots yet`}
          detail={gt`Make a bot on your computer under Bots. It shows up here to chat with and control.`}
        />
      ) : (
        list.data.bots.map((bot) => (
          <BotRow key={bot.id} environmentId={props.environmentId} bot={bot} />
        ))
      )}
    </View>
  );
}

function BotRow(props: { readonly environmentId: EnvironmentId; readonly bot: Bot }) {
  const { bot, environmentId } = props;
  const gt = useGT();
  const navigation = useNavigation();
  const setEnabled = useAtomCommand(botsEnvironment.setEnabled, {
    label: "Bots",
    reportFailure: false,
  });
  const state = botRunState(bot);
  const toggle = async (enabled: boolean) => {
    const result = await setEnabled({ environmentId, input: { id: bot.id, enabled } });
    if (result._tag === "Failure") {
      Dialog.alert(
        enabled
          ? gt`Couldn't start ${{ name: bot.name }}`
          : gt`Couldn't stop ${{ name: bot.name }}`,
        botFailure(squashAtomCommandFailure(result)) ?? undefined,
      );
    }
  };
  return (
    <View className="flex-row items-center gap-3 border-b border-border-subtle px-5 py-3">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${bot.name}, ${state === "on" ? gt`on` : gt`off`}`}
        className="min-w-0 flex-1 gap-0.5 active:opacity-70"
        onPress={() => navigation.navigate("BotDetail", { environmentId, botId: bot.id })}
      >
        <Text className="font-t3-medium text-base text-foreground" numberOfLines={1}>
          {bot.name}
        </Text>
        <Text className={cn("text-xs", state === "on" ? "text-primary" : "text-foreground-muted")}>
          {state === "on" ? gt`On` : gt`Off`}
          {" · "}
          {bot.kind === "team" ? gt`Team bot` : gt`Personal bot`}
        </Text>
      </Pressable>
      <NativeSwitch
        accessibilityLabel={
          state === "on" ? gt`Stop ${{ name: bot.name }}` : gt`Start ${{ name: bot.name }}`
        }
        value={bot.enabled}
        onValueChange={(enabled) => void toggle(enabled)}
      />
    </View>
  );
}
