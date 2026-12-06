import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  resolveHandoffEndpoints,
  resolveThreadSwitchNote,
  switchNoteDetails,
  type HandoffSwitchItem,
  type SwitchNote,
  type HandoffEndpoints,
} from "@t3tools/client-runtime/handoff";
import { resolveModelShortName } from "@t3tools/client-runtime/provider-clients";
import {
  normalizeProviderAccentColor,
  resolveProviderInstanceDisplayName,
  shouldShowInstanceBadge,
} from "@t3tools/client-runtime/state/provider-instance-display";
import {
  type EnvironmentId,
  type OrchestrationV2ModelSwitch,
  type OrchestrationV2ProjectedTurnItem,
  type ProviderInstanceId,
  resolveEnvironmentMachineKind,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { type ReactNode, useMemo } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";
import { ProviderIcon, ProviderInstanceIcon } from "../modelPicker/ProviderIcon.tsx";
import { MACHINE_SYMBOLS } from "../settings/EnvironmentRows.tsx";

type HandoffProvider = ServerProvider & {
  readonly driverKind: ServerProvider["driver"];
  readonly acpRegistryAgentId: string | undefined;
};

function handoffEndpointsAtom(
  environmentId: EnvironmentId,
  { item, sourceThreadId }: OrchestrationV2ProjectedTurnItem,
) {
  let previous: ReturnType<typeof resolveHandoffEndpoints> | null = null;
  const ref = scopeThreadRef(environmentId, sourceThreadId);
  return Atom.make((get) => {
    if (item.type !== "handoff") return null;
    const projection = get(environmentThreadDetails.threadAtom(ref))?.projection;
    const next = resolveHandoffEndpoints(item, projection?.runs ?? []);
    if (JSON.stringify(next) !== JSON.stringify(previous)) previous = next;
    return previous;
  });
}

export function ThreadContextDivider(props: {
  readonly label: string;
  readonly icon?: string;
  readonly failed?: boolean;
  readonly active?: boolean;
  readonly children?: ReactNode;
}) {
  const theme = useTheme();
  const color = props.failed ? theme.danger : props.active ? theme.working : theme.muted;
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingLeft: 20,
        paddingRight: 16,
        paddingTop: 4,
        paddingBottom: 4,
      }}
    >
      {props.icon === undefined ? null : (
        <View layout={{ width: 20 }}>
          <Icon
            name={props.icon}
            size={13}
            color={props.failed ? theme.danger : theme.iconSubtle}
          />
        </View>
      )}
      <View
        layout={{ flex: 1, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}
      >
        <Text
          fontSize={12}
          fontWeight="medium"
          color={color}
          numberOfLines={props.failed ? 0 : 2}
          layout={{ flexShrink: 1 }}
        >
          {props.label}
        </Text>
        {props.children}
      </View>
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
      <Text fontSize={12} fontWeight="medium" color={theme.muted} numberOfLines={1}>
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
        <Text fontSize={12} numberOfLines={1} color={color} layout={{ flexShrink: 1 }}>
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

/** A context handoff row in the feed, showing the models handed off between. */
export function ThreadHandoffRow(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
}) {
  const m = useMessages();
  const { item } = props.projectedItem;
  const endpointsAtom = useMemo(
    () => handoffEndpointsAtom(props.environmentId, props.projectedItem),
    [props.environmentId, props.projectedItem],
  );
  const endpoints = useAtomValue(endpointsAtom);
  if (item.type !== "handoff" || endpoints === null) return null;
  return (
    <ThreadHandoffDivider
      environmentId={props.environmentId}
      endpoints={endpoints}
      label={m(msg("Context handoff"))}
      failed={item.status === "failed"}
    />
  );
}

export function ThreadHandoffDivider(props: {
  readonly environmentId: EnvironmentId;
  readonly endpoints: HandoffEndpoints;
  readonly label: string;
  readonly failed?: boolean;
}) {
  const theme = useTheme();
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const { endpoints } = props;
  const providers: ReadonlyArray<HandoffProvider> = (config?.providers ?? []).map((provider) => {
    const rawConfig = config?.settings.providerInstances[provider.instanceId]?.config;
    const instanceConfig =
      rawConfig !== null && typeof rawConfig === "object"
        ? (rawConfig as Readonly<Record<string, unknown>>)
        : null;
    const agentId = instanceConfig?.source === "local" ? undefined : instanceConfig?.agentId;
    return {
      ...provider,
      driverKind: provider.driver,
      accentColor: normalizeProviderAccentColor(provider.accentColor),
      acpRegistryAgentId: typeof agentId === "string" ? agentId.trim() || undefined : undefined,
    };
  });
  return (
    <ThreadContextDivider
      label={props.label}
      icon="arrow.left.arrow.right"
      failed={props.failed === true}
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
        {endpoints.from.map((endpoint, index) => (
          <View
            key={`${endpoint.instanceId}:${endpoint.model ?? ""}`}
            layout={{ flexDirection: "row", alignItems: "center" }}
          >
            <HandoffEndpoint {...endpoint} providers={providers} />
            {index < endpoints.from.length - 1 ? (
              <Text fontSize={12} color={theme.muted}>
                ,
              </Text>
            ) : null}
          </View>
        ))}
        {endpoints.from.length > 0 ? (
          <Icon
            name="arrow.right"
            size={12}
            color={props.failed ? theme.danger : theme.iconSubtle}
          />
        ) : null}
        <HandoffEndpoint {...endpoints.to} providers={providers} />
      </View>
    </ThreadContextDivider>
  );
}

function HandoffEndpoint(props: {
  readonly instanceId: ProviderInstanceId;
  readonly model?: string | undefined;
  readonly providers: ReadonlyArray<HandoffProvider>;
}) {
  const theme = useTheme();
  const provider = props.providers.find((candidate) => candidate.instanceId === props.instanceId);
  const model = provider?.models.find((candidate) => candidate.slug === props.model);
  const label =
    (model ? resolveModelShortName(model, provider?.driver) : undefined) ??
    model?.name ??
    props.model ??
    (provider ? resolveProviderInstanceDisplayName(provider) : props.instanceId);
  const showBadge = provider !== undefined && shouldShowInstanceBadge(provider, props.providers);
  return (
    <Pressable
      onPress={() =>
        alert(label, provider ? resolveProviderInstanceDisplayName(provider) : props.instanceId)
      }
      layout={{
        minHeight: 24,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
      }}
    >
      {showBadge && provider !== undefined ? (
        <ProviderInstanceIcon
          driver={provider.driver}
          iconUrl={provider.iconUrl}
          size={14}
          displayName={resolveProviderInstanceDisplayName(provider)}
          accentColor={provider.accentColor}
          showBadge
        />
      ) : (
        <ProviderIcon
          driver={provider?.driver ?? props.instanceId}
          iconUrl={provider?.iconUrl}
          size={12}
        />
      )}
      <Text fontSize={12} color={theme.muted} numberOfLines={1} layout={{ flexShrink: 1 }}>
        {label}
      </Text>
    </Pressable>
  );
}
