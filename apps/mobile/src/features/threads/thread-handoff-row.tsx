import * as Dialog from "../../components/ui/Dialog";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  resolveThreadSwitchNote,
  switchNoteDetails,
  type HandoffSwitchItem,
  type SwitchNote,
} from "@t3tools/client-runtime/handoff";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts";
import type { EnvironmentId, OrchestrationV2ModelSwitch, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { Pressable, View, type ColorValue } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ProviderInstanceIcon } from "../../components/ProviderIcon";
import { environmentThreadDetails } from "../../state/threads";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { useEnvironments } from "../../state/environments";
import { cn } from "../../lib/cn";
import { serverEnvironment } from "../../state/server";
import { ThreadContextDivider } from "./thread-context-divider";

/** Where a thread that moved from another machine picks up; what is above it happened there. */
export function ThreadMovedDivider(props: {
  fromEnvironmentId: EnvironmentId | undefined;
  toEnvironmentId: EnvironmentId;
  iconColor: ColorValue;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const find = (id: EnvironmentId | undefined) =>
    environments.find((environment) => environment.environmentId === id);
  const from = find(props.fromEnvironmentId);
  const to = find(props.toEnvironmentId);
  const endpoint = (environment: NonNullable<typeof from>) => (
    <View className="max-w-full flex-row items-center gap-1.5">
      <EnvironmentMachineSymbol
        kind={resolveEnvironmentMachineKind(environment.serverConfig)}
        size={12}
        tintColorClassName="accent-foreground-muted"
      />
      <Text numberOfLines={1} className="shrink font-t3-medium text-xs text-foreground-muted">
        {environment.label}
      </Text>
    </View>
  );
  const arrives = to !== undefined && to.environmentId !== from?.environmentId ? to : null;
  return (
    // Imported messages above have no footer row, so the divider brings its own space.
    <View className="mt-3">
      <ThreadContextDivider
        icon="arrow.up.right"
        iconColor={props.iconColor}
        label={from !== undefined && arrives === null ? gt`Thread moved from` : gt`Thread moved`}
      >
        <View className="flex-row flex-wrap items-center gap-1.5">
          {from === undefined ? (
            <Text className="text-xs text-foreground-muted">{gt`from another machine`}</Text>
          ) : (
            endpoint(from)
          )}
          {arrives !== null ? (
            <>
              <SymbolView name="arrow.right" size={12} tintColor={props.iconColor} />
              {endpoint(arrives)}
            </>
          ) : null}
        </View>
      </ThreadContextDivider>
    </View>
  );
}

const noHandoffThread = Atom.make(null);

export function UserMessageSwitchNote(props: {
  environmentId: EnvironmentId;
  sourceThreadId: ThreadId;
  source: OrchestrationV2ModelSwitch | HandoffSwitchItem;
  surfaceColor: string;
}) {
  const m = useMessages();
  const providers = useAtomValue(serverEnvironment.providersValueAtom(props.environmentId)) ?? [];
  const thread = useAtomValue(
    "type" in props.source
      ? environmentThreadDetails.quietThreadAtom(
          scopeThreadRef(props.environmentId, props.sourceThreadId),
        )
      : noHandoffThread,
  );
  const note = resolveThreadSwitchNote(props.source, thread?.projection, providers);
  if (note === null) return null;

  const detail = switchNoteDetails(note, m);
  const color =
    note.handoffStatus === "failed" ? "text-danger-foreground" : "text-foreground-muted";
  const endpoint = ({ provider, instanceId, providerName, label }: SwitchNote["to"]) => (
    <View className="shrink flex-row items-center gap-1">
      {note.providerChanged ? (
        <ProviderInstanceIcon
          provider={provider?.driver ?? instanceId}
          iconUrl={provider?.iconUrl ?? null}
          size={14}
          displayName={providerName}
          {...(provider?.accentColor ? { accentColor: provider.accentColor } : {})}
          showBadge={note.showAccountNames}
          surfaceColor={props.surfaceColor}
        />
      ) : null}
      {label ? (
        <Text numberOfLines={1} className={cn("shrink text-xs", color)}>
          {label}
        </Text>
      ) : null}
    </View>
  );
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${detail.title}. ${detail.transition}`}
      className="mt-1 max-w-full flex-row items-center gap-1 self-end pr-0.5"
      hitSlop={{ top: 6, bottom: 6 }}
      onPress={() => Dialog.alert(detail.title, detail.transition)}
    >
      {note.providerChanged || note.modelChanged || note.effortChanged ? (
        <>
          {note.from ? (
            <>
              {endpoint(note.from)}
              <Text className={cn("text-xs", color)}>→</Text>
            </>
          ) : null}
          {endpoint(note.to)}
        </>
      ) : (
        <Text className={cn("text-xs", color)}>{detail.title}</Text>
      )}
    </Pressable>
  );
}
