import { useAtomValue } from "@effect/atom-react";
import { startMessagingDm } from "@t3tools/client-runtime/state/team-relay";
import { appAtomRegistry } from "../../state/atom-registry";
import { teamRelayEnvironment } from "../messaging/messagingState";
import { useRef, useState } from "react";
import { SearchField } from "../../components/ui/SearchField";
import { RelativeTime } from "../../components/RelativeTime";
import { BotAvatar, useBotStatus } from "./BotChat";
import type { Bot } from "@t3tools/contracts/bots";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { StackActions, useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { Pressable, View, type TextInputInstance } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenEmptyState } from "../../components/ui/ScreenEmptyState";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { cn } from "../../lib/cn";
import { useEnvironments } from "../../state/environments";
import { formatEnvironmentQueryError } from "../../state/query";
import { TruSphereSignInButton } from "../cloud/TruSphereSignInButton";
import { useCloudAccount } from "../cloud/useCloudAccount";
import { useWorkspaceTabControls } from "../layout/workspace/WorkspaceTabsContext";
import { openAccount } from "../layout/account-presentation";
import { PersonalSlackPromptCard } from "../settings/PersonalSlackPromptCard";
import { botDirectoryAtom } from "./botsState";

export function BotsScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const clearance = useWorkspaceTabControls()?.bottomClearance ?? 0;
  const [query, setQuery] = useState("");
  const m = useMessages();
  const navigation = useNavigation();
  const directory = useAtomValue(botDirectoryAtom);
  const { own, team, empty } = directory.groups(query);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const openTeam = async (pubkey: string) => {
    if (!directory.environmentId || busy) return;
    setBusy(true);
    setFailure(null);
    const result = await startMessagingDm(
      appAtomRegistry,
      teamRelayEnvironment,
      directory.environmentId,
      pubkey,
      gt`Couldn't start the conversation.`,
    );
    setBusy(false);
    if (!result.params) return setFailure(result.error);
    if (navigation.isFocused()) navigation.navigate("MessagingConversation", result.params);
  };
  const search = useRef<TextInputInstance>(null);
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
      keyboardShouldPersistTaps="handled"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, clearance) + 16 }}
    >
      <View className="flex-row px-4 py-3">
        <SearchField
          autoFocus={false}
          inputRef={search}
          accessibilityLabel={gt`Search bots`}
          placeholder={gt`Search bots`}
          clearAccessibilityLabel={gt`Clear search`}
          value={query}
          onChangeText={setQuery}
        />
      </View>
      {query.trim() ? null : <PersonalSlackPromptCard />}
      {directory.lists.map(({ environmentId, result }) =>
        result._tag === "Failure" ? (
          <Text key={environmentId} className="px-5 py-3 text-sm text-danger-foreground">
            {formatEnvironmentQueryError(result.cause, m)}
          </Text>
        ) : null,
      )}
      {own.map(({ environmentId, rows }) => (
        <View key={environmentId}>
          {connected.length > 1 ? (
            <Text className="px-5 pb-1 pt-3 text-xs uppercase text-foreground-muted">
              {connected.find((env) => env.environmentId === environmentId)?.label}
            </Text>
          ) : null}
          {rows.map((bot) => (
            <BotRow key={bot.id} environmentId={environmentId} bot={bot} />
          ))}
        </View>
      ))}
      {team.length ? (
        <View>
          <Text className="px-5 pb-1 pt-3 text-xs uppercase text-foreground-muted">{gt`Team bots`}</Text>
          {failure ? <Text className="px-5 text-danger-foreground">{failure}</Text> : null}
          {team.map((person) => (
            <BotListRow
              key={person.pubkey}
              name={person.displayName}
              owner={gt`Team bot`}
              onPress={() => void openTeam(person.pubkey)}
            />
          ))}
        </View>
      ) : null}
      {empty &&
      !directory.pending &&
      directory.lists.every((list) => list.result._tag === "Success") ? (
        query.trim() ? (
          <EmptyState
            variant="plain"
            title={gt`No matching bots`}
            detail={gt`Try a different name.`}
          />
        ) : (
          <EmptyState
            variant="plain"
            title={gt`No bots yet`}
            detail={gt`Make a bot on your computer under Bots. It shows up here to chat with and control.`}
          />
        )
      ) : null}
    </ScreenScrollView>
  );
}

function BotRow(props: { readonly environmentId: EnvironmentId; readonly bot: Bot }) {
  const { bot, environmentId } = props;
  const gt = useGT();
  const navigation = useNavigation();
  const status = useBotStatus(environmentId, bot);
  const owner = bot.kind === "team" ? gt`Team bot` : gt`Your bot`;
  const openChat = () => {
    const params = { environmentId, botId: bot.id };
    if (bot.latestThreadId)
      navigation.dispatch(StackActions.push("Thread", { ...params, threadId: bot.latestThreadId }));
    else navigation.navigate("NewBotChat", params);
  };
  return <BotListRow name={bot.name} owner={owner} status={status} onPress={openChat} />;
}
function BotListRow({
  name,
  owner,
  status,
  onPress,
}: {
  name: string;
  owner: string;
  status?: ReturnType<typeof useBotStatus>;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      className="flex-row items-center gap-3 px-4 active:bg-row-hover"
      onPress={onPress}
    >
      <BotAvatar />
      <View className="min-w-0 flex-1 flex-row items-center gap-2 border-b border-border-subtle py-3">
        <View className="min-w-0 flex-1 gap-0.5">
          <Text
            className={cn(
              "text-base text-foreground",
              status?.waiting ? "font-t3-bold" : "font-t3-medium",
            )}
          >
            {name}
          </Text>
          {status ? (
            <Text className="text-sm text-foreground-secondary">
              {status.label}
              {status.at ? (
                <>
                  {" "}
                  · <RelativeTime timestamp={status.at} />
                </>
              ) : null}
            </Text>
          ) : null}
        </View>
        <View className="items-end gap-1">
          <Text className="text-xs text-foreground-muted">{owner}</Text>
          {status?.waiting ? <View className="size-2.5 rounded-full bg-primary" /> : null}
        </View>
      </View>
    </Pressable>
  );
}
