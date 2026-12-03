import {
  dismissExceptionItem,
  restoreDismissedExceptions,
  selectBotExceptionsInbox,
  type BotExceptionItem,
} from "@t3tools/client-runtime/state/bot-exceptions-inbox";
import type { EnvironmentId, WorkflowRunsSnapshot } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { mobilePreferencesAtom } from "../../state/preferences";

function categoryLabel(category: BotExceptionItem["category"]): string {
  switch (category) {
    case "waiting_on_person":
      return "waiting";
    case "failed":
      return "failed";
    case "important_delivery":
      return "delivery";
  }
}

function ExceptionRow(props: {
  readonly item: BotExceptionItem;
  readonly onOpen: () => void;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  const { item } = props;
  return (
    <View className="flex-row items-center gap-2 border-b border-border-subtle px-5 py-2.5">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${item.title}, ${categoryLabel(item.category)}`}
        className="min-w-0 flex-1 gap-0.5 active:opacity-70"
        onPress={props.onOpen}
      >
        <Text className="font-t3-medium text-sm text-foreground" numberOfLines={1}>
          {item.title}
        </Text>
        {item.detail !== null ? (
          <Text className="text-xs text-foreground-muted" numberOfLines={2}>
            {item.detail}
          </Text>
        ) : null}
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt("Dismiss")}
        className="p-1.5 active:opacity-60"
        onPress={props.onDismiss}
      >
        <SymbolView name="xmark" size={14} tintColorClassName="text-foreground-muted" />
      </Pressable>
    </View>
  );
}

export interface BotExceptionsInboxSectionProps {
  readonly sections: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly snapshot: WorkflowRunsSnapshot | null;
  }>;
  readonly onOpenRun: (environmentId: EnvironmentId, runId: string) => void;
}

/**
 * The bot exceptions inbox on the Workflows tab, over the snapshots the screen already holds.
 * No extra query runs for it, and a dismiss is local to the device and reversible.
 */
export function BotExceptionsInboxSection(props: BotExceptionsInboxSectionProps) {
  const gt = useGT();
  const messages = useMessages();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const enabled = AsyncResult.isSuccess(preferences)
    ? preferences.value.botExceptionsInboxEnabled === true
    : false;
  const [dismissed, setDismissed] = useState<Readonly<Record<string, string>>>({});
  if (!enabled) return null;

  const items = props.sections.flatMap(({ environmentId, snapshot }) =>
    snapshot === null
      ? []
      : selectBotExceptionsInbox({
          environmentId,
          shells: [],
          bots: [],
          tasks: [],
          projects: [],
          workflowSnapshot: snapshot,
          dismissedSignatures: dismissed,
          resolve: messages,
        }).items,
  );
  const dismissedCount = props.sections.reduce((count, { environmentId, snapshot }) => {
    if (snapshot === null) return count;
    return (
      count +
      selectBotExceptionsInbox({
        environmentId,
        shells: [],
        bots: [],
        tasks: [],
        projects: [],
        workflowSnapshot: snapshot,
        dismissedSignatures: dismissed,
        resolve: messages,
      }).dismissedCount
    );
  }, 0);

  return (
    <View className="border-b border-border-subtle pb-1">
      <View className="flex-row items-center gap-2 px-5 pb-1 pt-3">
        <SymbolView
          name="tray.and.arrow.down"
          size={15}
          tintColorClassName="text-foreground-muted"
        />
        <Text className="flex-1 font-t3-bold text-xs uppercase tracking-wide text-foreground-muted">
          <T>Exceptions inbox</T>
        </Text>
        {dismissedCount > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Restore dismissed")}
            className="active:opacity-60"
            onPress={() => setDismissed(restoreDismissedExceptions())}
          >
            <Text className="text-xs text-primary">
              <T>Restore dismissed</T>
            </Text>
          </Pressable>
        ) : null}
      </View>
      {items.length === 0 ? (
        <Text className="px-5 pb-2 text-xs text-foreground-muted">
          <T>Nothing needs you. Exceptions and important deliveries land here.</T>
        </Text>
      ) : (
        items.map((item) => (
          <ExceptionRow
            key={item.key}
            item={item}
            onOpen={() => {
              if (item.workflowRunId !== null) {
                props.onOpenRun(item.environmentId, item.workflowRunId);
              }
            }}
            onDismiss={() => setDismissed((current) => dismissExceptionItem(current, item))}
          />
        ))
      )}
    </View>
  );
}
