import { useAtomValue } from "@effect/atom-react";
import { buildBotRosterView } from "@t3tools/client-runtime/state/bot-platform";
import type { BotProfile, EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { ScrollView, View, type TextInputInstance } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { EmptyState } from "../../components/ui/EmptyState";
import { Notice } from "../../components/ui/Notice";
import { SearchField } from "../../components/ui/SearchField";
import { botPlatformEnvironment } from "../../state/botPlatform";
import { useEnvironments } from "../../state/environments";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { BotPinnedRow, BotRow } from "./BotRosterItems";
import { CreateBotSheet } from "./CreateBotSheet";
import { useBotRoster, useOpenBotConversation } from "./use-bot-platform";

const MAX_CONTENT_WIDTH = 720;

function matchesQuery(bot: BotProfile, query: string) {
  const needle = query.trim().toLowerCase();
  return (
    needle.length === 0 ||
    bot.name.toLowerCase().includes(needle) ||
    bot.description.toLowerCase().includes(needle)
  );
}

function EnvironmentRoster(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
  readonly query: string;
  readonly busyBotId: string | null;
  readonly onOpen: (environmentId: EnvironmentId, bot: BotProfile) => void;
}) {
  const gt = useGT();
  const roster = useBotRoster(props.environmentId);
  const visible = roster.bots.filter((bot) => !bot.hidden && matchesQuery(bot, props.query));
  const view = buildBotRosterView({ bots: visible, sections: roster.sections });
  const open = (bot: BotProfile) => props.onOpen(props.environmentId, bot);
  const groups = [
    ...view.groupedSections
      .filter((group) => group.bots.length > 0)
      .map((group) => ({ key: group.section.id, title: group.section.name, bots: group.bots })),
    ...(view.ungroupedBots.length > 0
      ? [
          {
            key: "ungrouped",
            title: view.groupedSections.length > 0 ? gt("Other bots") : undefined,
            bots: view.ungroupedBots,
          },
        ]
      : []),
  ];
  if (roster.unavailable) {
    return props.label === null ? (
      <EmptyState
        variant="plain"
        title={gt("Bots aren't available here")}
        detail={gt("This environment's server doesn't run the bot platform.")}
      />
    ) : null;
  }
  if (roster.loading) return null;
  return (
    <View className="gap-4">
      {props.label === null ? null : (
        <Text className="px-2 font-t3-medium text-xs text-foreground-muted">{props.label}</Text>
      )}
      <BotPinnedRow bots={view.pinnedBots} busyBotId={props.busyBotId} onOpen={open} />
      {groups.map((group) => (
        <SettingsSection key={group.key} title={group.title}>
          {group.bots.map((bot, index) => (
            <BotRow
              key={bot.id}
              bot={bot}
              busy={props.busyBotId === bot.id}
              separated={index > 0}
              onPress={() => open(bot)}
            />
          ))}
        </SettingsSection>
      ))}
      {visible.length === 0 && props.query.trim().length === 0 && props.label === null ? (
        <EmptyState
          variant="plain"
          title={gt("No bots yet")}
          detail={gt(
            "A bot keeps one ongoing chat, remembers what matters, and uses your services.",
          )}
        />
      ) : null}
    </View>
  );
}

/** The Bots tab: every bot on the connected environments, pinned ones first. */
export function BotsTabScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const searchRef = useRef<TextInputInstance>(null);
  const { environments } = useEnvironments();
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const [busyBotId, setBusyBotId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const conversation = useOpenBotConversation();
  const permissionKey = JSON.stringify(
    environments.map((environment) => environment.environmentId),
  );
  const creatableAtom = (() => {
    const ids: readonly EnvironmentId[] = JSON.parse(permissionKey);
    return Atom.make((get) =>
      ids.filter((id) => get(botPlatformEnvironment.botsCreate.permissionAtom(id))),
    );
  })();
  const creatable = useAtomValue(creatableAtom);
  const targets = environments.filter((environment) =>
    creatable.includes(environment.environmentId),
  );
  const openBot = async (environmentId: EnvironmentId, bot: BotProfile) => {
    setBusyBotId(bot.id);
    setError(null);
    const failure = await conversation.open(environmentId, bot);
    setBusyBotId(null);
    setError(failure);
  };
  return (
    <SettingsScreen
      title={gt("Bots", { $context: "screen title, list of personal chat bots" })}
      workspaceRoot
      actions={[
        {
          accessibilityLabel: gt("New bot"),
          icon: "plus",
          disabled: targets.length === 0,
          onPress: () => setCreating(true),
        },
      ]}
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="px-4 pt-3"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 96 }}
      >
        <View className="w-full gap-5 self-center" style={{ maxWidth: MAX_CONTENT_WIDTH }}>
          <SearchField
            inputRef={searchRef}
            autoFocus={false}
            accessibilityLabel={gt("Search bots")}
            clearAccessibilityLabel={gt("Clear search")}
            placeholder={gt("Search bots")}
            value={query}
            onChangeText={setQuery}
          />
          {error === null ? null : (
            <Notice
              tone="danger"
              message={error}
              onDismiss={() => setError(null)}
              dismissLabel={gt("Dismiss")}
            />
          )}
          {environments.length === 0 ? (
            <EmptyState
              variant="plain"
              title={gt("No environment connected")}
              detail={gt("Connect an environment to chat with its bots.")}
            />
          ) : (
            environments.map((environment) => (
              <EnvironmentRoster
                key={environment.environmentId}
                environmentId={environment.environmentId}
                label={environments.length > 1 ? environment.label : null}
                query={query}
                busyBotId={busyBotId}
                onOpen={(environmentId, bot) => void openBot(environmentId, bot)}
              />
            ))
          )}
        </View>
      </ScrollView>
      {creating ? (
        <CreateBotSheet
          targets={targets.map((environment) => ({
            environmentId: environment.environmentId,
            label: environment.label,
          }))}
          onClose={() => setCreating(false)}
          onCreated={(environmentId, bot) => {
            setCreating(false);
            void openBot(environmentId, bot);
          }}
        />
      ) : null}
    </SettingsScreen>
  );
}
