import type { BotId, BotMemoryScope, EnvironmentId } from "@t3tools/contracts";
import { useRef, useState } from "react";
import { ScrollView, View, type TextInputInstance } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Chip } from "../../components/ui/Chip";
import { SearchField } from "../../components/ui/SearchField";
import { BotMemoryPanel } from "./BotMemoryPanel";
import { BotReviewSettingsSection } from "./BotReviewSettingsSection";
import { BotSettingsScaffold } from "./BotSettingsScaffold";
import { useBotRoster } from "./use-bot-platform";

const SCOPE_FILTERS: ReadonlyArray<{
  readonly scope: BotMemoryScope | null;
  readonly label: string;
}> = [
  { scope: null, label: "All" },
  { scope: "shared", label: "Shared" },
  { scope: "bot", label: "One bot" },
  { scope: "project", label: "Project" },
];

function MemoryManager(props: { readonly environmentId: EnvironmentId }) {
  const searchRef = useRef<TextInputInstance>(null);
  const roster = useBotRoster(props.environmentId);
  const [scope, setScope] = useState<BotMemoryScope | null>(null);
  const [botId, setBotId] = useState<BotId | null>(null);
  const [search, setSearch] = useState("");
  const bots = roster.bots.filter((bot) => bot.deletedAt === null);
  if (roster.unavailable) {
    return (
      <Text className="px-1 text-sm text-foreground-muted">
        {"This environment's server doesn't run the bot platform."}
      </Text>
    );
  }
  return (
    <View className="gap-5">
      <SearchField
        inputRef={searchRef}
        autoFocus={false}
        accessibilityLabel={"Search memory"}
        clearAccessibilityLabel={"Clear search"}
        placeholder={"Search memory"}
        value={search}
        onChangeText={setSearch}
      />
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerClassName="gap-2"
      >
        {SCOPE_FILTERS.map((filter) => (
          <Chip
            key={filter.scope ?? "all"}
            label={filter.label}
            selected={scope === filter.scope}
            onPress={() => setScope(filter.scope)}
          />
        ))}
      </ScrollView>
      {bots.length === 0 ? null : (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerClassName="gap-2"
        >
          <Chip label={"Every bot"} selected={botId === null} onPress={() => setBotId(null)} />
          {bots.map((bot) => (
            <Chip
              key={bot.id}
              label={bot.name}
              selected={botId === bot.id}
              onPress={() => setBotId(bot.id)}
            />
          ))}
        </ScrollView>
      )}
      {roster.loading ? null : (
        <BotMemoryPanel
          environmentId={props.environmentId}
          botId={botId}
          {...(scope === null ? {} : { scope })}
          search={search}
        />
      )}
      {botId === null ? (
        <Text className="px-1 text-sm text-foreground-muted">
          {"Choose a bot to set up its after-chat review."}
        </Text>
      ) : (
        <BotReviewSettingsSection environmentId={props.environmentId} botId={botId} />
      )}
    </View>
  );
}

/** Settings → Memory: everything the bots remember, and when they review chats. */
export function SettingsMemoryRouteScreen() {
  return (
    <BotSettingsScaffold title={"Memory"}>
      {(environmentId) => <MemoryManager key={environmentId} environmentId={environmentId} />}
    </BotSettingsScaffold>
  );
}
