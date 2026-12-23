import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  resolveThreadSwitchNote,
  switchNoteDetails,
  type HandoffSwitchItem,
  type SwitchNote,
} from "@t3tools/client-runtime/handoff";
import {
  type EnvironmentId,
  type OrchestrationV2ModelSwitch,
  resolveEnvironmentMachineKind,
  type ThreadId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import type { ReactNode } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { Shimmer } from "../../ui/Shimmer.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";
import { ProviderInstanceIcon } from "../modelPicker/ProviderIcon.tsx";
import { MACHINE_SYMBOLS } from "../settings/EnvironmentRows.tsx";

const DIVIDER_LABEL = { flexShrink: 1 } as const;

/** A divider's label; while active it shimmers in medium weight, like apps/mobile's. */
export function ContextDividerLabel(props: {
  readonly label: string;
  readonly color: string;
  readonly active: boolean;
}) {
  const theme = useTheme();
  if (!props.active) {
    return (
      <Text fontSize={12} color={props.color} numberOfLines={2} layout={DIVIDER_LABEL}>
        {props.label}
      </Text>
    );
  }
  const copy = (color: string) => (
    <Text fontSize={12} fontWeight="medium" color={color} numberOfLines={1} layout={DIVIDER_LABEL}>
      {props.label}
    </Text>
  );
  return <Shimmer active base={copy(theme.muted)} highlight={copy(theme.foreground)} />;
}

export function ThreadContextDivider(props: {
  readonly label: string;
  readonly detail?: string | undefined;
  readonly icon?: string;
  readonly failed?: boolean;
  readonly active?: boolean;
  readonly children?: ReactNode;
}) {
  const theme = useTheme();
  const color = props.failed ? theme.danger : props.active ? theme.working : theme.muted;
  const hasDetail = Boolean(props.detail);
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: hasDetail ? "flex-start" : "center",
        gap: 6,
        paddingLeft: 20,
        paddingRight: 16,
        paddingTop: 4,
        paddingBottom: 4,
      }}
    >
      {props.icon === undefined ? null : (
        <View layout={{ width: 20, ...(hasDetail ? { paddingTop: 2 } : {}) }}>
          <Icon
            name={props.icon}
            size={13}
            color={props.failed ? theme.danger : theme.iconSubtle}
          />
        </View>
      )}
      {hasDetail ? (
        <View layout={{ flex: 1, minWidth: 0, flexDirection: "column", gap: 2 }}>
          <Text
            fontSize={12}
            fontWeight="medium"
            color={color}
            numberOfLines={0}
            layout={{ flexShrink: 1 }}
          >
            {props.label}
          </Text>
          <Text fontSize={12} color={theme.muted} numberOfLines={0} layout={{ flexShrink: 1 }}>
            {props.detail}
          </Text>
          {props.children}
        </View>
      ) : (
        <View
          layout={{
            flex: 1,
            minWidth: 0,
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 6,
          }}
        >
          {props.active ? (
            <ContextDividerLabel active color={color} label={props.label} />
          ) : (
            <Text
              fontSize={12}
              fontWeight="medium"
              color={color}
              numberOfLines={props.failed ? 0 : 2}
              layout={{ flexShrink: 1 }}
            >
              {props.label}
            </Text>
          )}
          {props.children}
        </View>
      )}
    </View>
  );
}

/** Where a thread that moved from another machine picks up; what is above it happened there. */
export function ThreadMovedDivider(props: {
  readonly fromEnvironmentId: EnvironmentId | undefined;
  readonly toEnvironmentId: EnvironmentId;
}) {
  const theme = useTheme();
  const m = useMessages();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const from =
    props.fromEnvironmentId === undefined ? undefined : presentations.get(props.fromEnvironmentId);
  const to = presentations.get(props.toEnvironmentId);
  const endpoint = (entry: NonNullable<typeof from>) => (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
      <Icon
        name={MACHINE_SYMBOLS[resolveEnvironmentMachineKind(entry.serverConfig)]}
        size={12}
        color={theme.muted}
      />
      <Text
        fontSize={12}
        fontWeight="medium"
        color={theme.muted}
        numberOfLines={1}
        iosRenderer="label"
      >
        {entry.entry.target.label}
      </Text>
    </View>
  );
  const arrives = to !== undefined && props.toEnvironmentId !== props.fromEnvironmentId ? to : null;
  return (
    <View layout={{ paddingTop: 12 }}>
      <ThreadContextDivider
        icon="arrow.up.right"
        label={
          from !== undefined && arrives === null
            ? m(msg("Thread moved from"))
            : m(msg("Thread moved"))
        }
      >
        <View
          layout={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "center",
            gap: 6,
          }}
        >
          {from === undefined ? (
            <Text fontSize={12} color={theme.muted}>
              {m(msg("from another machine"))}
            </Text>
          ) : (
            endpoint(from)
          )}
          {arrives !== null ? (
            <>
              <Icon name="arrow.right" size={12} color={theme.iconSubtle} />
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
  readonly environmentId: EnvironmentId;
  readonly sourceThreadId: ThreadId;
  readonly source: OrchestrationV2ModelSwitch | HandoffSwitchItem;
}) {
  const m = useMessages();
  const theme = useTheme();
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
  const color = note.handoffStatus === "failed" ? theme.danger : theme.muted;
  const endpoint = ({ provider, instanceId, providerName, label }: SwitchNote["to"]) => (
    <View layout={{ flexDirection: "row", alignItems: "center", flexShrink: 1, gap: 4 }}>
      {note.providerChanged ? (
        <ProviderInstanceIcon
          driver={provider?.driver ?? instanceId}
          iconUrl={provider?.iconUrl}
          size={14}
          displayName={providerName}
          accentColor={provider?.accentColor}
          showBadge={note.showAccountNames}
        />
      ) : null}
      {label ? (
        <Text
          fontSize={12}
          numberOfLines={1}
          iosRenderer="label"
          color={color}
          layout={{ flexShrink: 1 }}
        >
          {label}
        </Text>
      ) : null}
    </View>
  );
  return (
    <Pressable
      layout={{ flexDirection: "row", alignItems: "center", gap: 4, marginRight: 2 }}
      onPress={() => alert(detail.title, detail.transition)}
    >
      {note.providerChanged || note.modelChanged || note.effortChanged ? (
        <>
          {note.from ? (
            <>
              {endpoint(note.from)}
              <Icon name="arrow.right" size={12} color={color} />
            </>
          ) : null}
          {endpoint(note.to)}
        </>
      ) : (
        <Text fontSize={12} color={color}>
          {detail.title}
        </Text>
      )}
    </Pressable>
  );
}
