import {
  selectBotExceptionsInbox,
  type BotExceptionItem,
} from "@t3tools/client-runtime/state/bot-exceptions-inbox";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, WorkflowRunsSnapshot } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react-native";
import { useMemo } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { mobilePreferencesAtom } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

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
 * No extra query runs for it. Dismissals live in server settings, so they survive restarts,
 * sync across devices, and merge per key when two clients dismiss at once.
 */
export function BotExceptionsInboxSection(props: BotExceptionsInboxSectionProps) {
  const gt = useGT();
  const messages = useMessages();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const enabled = AsyncResult.isSuccess(preferences)
    ? preferences.value.botExceptionsInboxEnabled === true
    : false;
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "inbox dismissals update",
  });
  // The section list is dynamic, so one memoized atom reads every environment's
  // dismissals; the family atom keeps each environment subscribed on its own.
  const environmentsKey = JSON.stringify(
    props.sections.map(({ environmentId }) => environmentId).sort(),
  );
  const dismissalsAtom = useMemo(
    () =>
      Atom.make((get) => {
        const out: Record<string, Readonly<Record<string, string>>> = {};
        for (const environmentId of JSON.parse(environmentsKey) as EnvironmentId[]) {
          const settings = get(serverEnvironment.settingsValueAtom(environmentId));
          out[environmentId] = settings?.botExceptionDismissals ?? {};
        }
        return out;
      }),
    [environmentsKey],
  );
  const dismissalsByEnvironment = useAtomValue(dismissalsAtom);
  if (!enabled) return null;

  const writeDismissals = (
    environmentId: EnvironmentId,
    entries: Readonly<Record<string, string | null>>,
  ) => {
    void updateSettings({
      environmentId,
      input: { patch: { botExceptionDismissals: entries } },
    }).then((result) => {
      if (result._tag !== "Failure") return;
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        gt("Could not update the dismissals."),
        error instanceof Error ? error.message : String(error),
      );
    });
  };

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
          dismissedSignatures: dismissalsByEnvironment[environmentId] ?? {},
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
        dismissedSignatures: dismissalsByEnvironment[environmentId] ?? {},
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
            onPress={() => {
              for (const [environmentId, entries] of Object.entries(dismissalsByEnvironment)) {
                writeDismissals(
                  environmentId as EnvironmentId,
                  Object.fromEntries(Object.keys(entries).map((key) => [key, null])),
                );
              }
            }}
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
            onDismiss={() => writeDismissals(item.environmentId, { [item.key]: item.signature })}
          />
        ))
      )}
    </View>
  );
}
