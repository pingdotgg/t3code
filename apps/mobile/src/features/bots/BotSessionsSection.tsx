import type { BotSession } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, View, type TextInputInstance } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SearchField } from "../../components/ui/SearchField";
import { botPlatformEnvironment } from "../../state/botPlatform";
import { useDebouncedValue } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { SettingsSection } from "../settings/components/SettingsSection";
import type { BotThreadContext } from "./use-bot-platform";

const HISTORY_SEARCH_DEBOUNCE_MS = 250;

function SessionRow(props: {
  readonly session: BotSession;
  readonly current: boolean;
  readonly excerpt?: string;
  readonly separated: boolean;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const title =
    props.session.title ??
    (props.session.endedAt === null ? gt("Current session") : gt("Earlier session"));
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: props.current }}
      disabled={props.current}
      onPress={props.onOpen}
      className={`gap-0.5 px-4 py-3 active:bg-subtle ${
        props.separated ? "border-t border-border-subtle" : ""
      }`}
    >
      <View className="flex-row items-center gap-2">
        <Text
          className={`min-w-0 flex-1 text-sm ${props.current ? "font-t3-bold" : "font-t3-medium"} text-foreground`}
          numberOfLines={1}
        >
          {title}
        </Text>
        <Text className="text-xs text-foreground-muted">
          <RelativeTime timestamp={props.session.startedAt} />
        </Text>
      </View>
      {props.excerpt ? (
        <Text className="text-xs text-foreground-muted" numberOfLines={2}>
          {props.excerpt}
        </Text>
      ) : null}
    </Pressable>
  );
}

/** The bot's sessions, newest first, a search across their history, and a fresh start. */
export function BotSessionsSection(props: {
  readonly context: BotThreadContext;
  readonly onOpenSession: (session: BotSession) => void;
  readonly onNewSession: () => void;
  readonly startingSession: boolean;
}) {
  const gt = useGT();
  const searchRef = useRef<TextInputInstance>(null);
  const [query, setQuery] = useState("");
  const { context } = props;
  const trimmed = query.trim();
  // Rapid typing sends one search after a pause; clearing the field shows sessions at once.
  const debounced = useDebouncedValue(trimmed, HISTORY_SEARCH_DEBOUNCE_MS);
  const searchText = trimmed.length === 0 ? "" : debounced;
  const search = useEnvironmentQuery(
    searchText.length === 0
      ? null
      : botPlatformEnvironment.sessionsSearchHistory({
          environmentId: context.environmentId,
          input: { botId: context.bot.id, query: searchText, limit: 20 },
        }),
  );
  const rows =
    trimmed.length === 0
      ? [...context.mainSessions].reverse().map((session) => ({ session, excerpt: undefined }))
      : (search.data?.hits ?? [])
          // A session matches once, with its first excerpt.
          .filter(
            (hit, index, hits) =>
              hits.findIndex((other) => other.session.id === hit.session.id) === index,
          )
          .map((hit) => ({ session: hit.session, excerpt: hit.excerpt }));
  return (
    <View className="gap-3">
      <Button
        label={gt("Start new session")}
        icon="plus"
        tone="secondary"
        size="compact"
        loading={props.startingSession}
        disabled={props.startingSession}
        onPress={props.onNewSession}
      />
      <SearchField
        inputRef={searchRef}
        autoFocus={false}
        accessibilityLabel={gt("Search this bot's history")}
        clearAccessibilityLabel={gt("Clear search")}
        placeholder={gt("Search history")}
        value={query}
        onChangeText={setQuery}
      />
      {rows.length === 0 ? (
        <Text className="px-1 py-2 text-sm text-foreground-muted">
          {trimmed.length === 0
            ? gt("No sessions yet.")
            : search.isPending || searchText !== trimmed
              ? gt("Searching…")
              : gt("Nothing matches “{query}”.", { query: trimmed })}
        </Text>
      ) : (
        <SettingsSection>
          {rows.map((row, index) => (
            <SessionRow
              key={row.session.id}
              session={row.session}
              current={row.session.id === context.session.id}
              {...(row.excerpt === undefined ? {} : { excerpt: row.excerpt })}
              separated={index > 0}
              onOpen={() => props.onOpenSession(row.session)}
            />
          ))}
        </SettingsSection>
      )}
    </View>
  );
}
