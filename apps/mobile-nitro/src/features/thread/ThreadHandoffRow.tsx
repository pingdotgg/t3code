import { MACHINE_SYMBOLS } from "@t3tools/client-runtime/machine-symbols";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  resolveHandoffEndpoints,
  resolveModelSwitchLabel,
  type HandoffEndpoints,
} from "@t3tools/client-runtime/handoff";
import { resolveModelShortName } from "@t3tools/client-runtime/provider-clients";
import {
  normalizeProviderAccentColor,
  resolveProviderInstanceDisplayName,
  shouldShowInstanceBadge,
} from "@t3tools/client-runtime/state/provider-instance-display";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ModelSwitch,
  OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { resolveEnvironmentMachineKind, type ServerProvider } from "@t3tools/contracts/server";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { type ReactNode, useMemo } from "react";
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
import { ProviderIcon, ProviderInstanceIcon } from "../modelPicker/ProviderIcon.tsx";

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

/** Shared horizontal rule divider with optional icon, label, and detail row. */
export function ThreadContextDivider(props: {
  readonly label: string;
  readonly icon?: string;
  readonly failed?: boolean;
  readonly active?: boolean;
  readonly children?: ReactNode;
}) {
  const theme = useTheme();
  const color = props.failed ? theme.danger : theme.muted;
  return (
    <View
      layout={{
        gap: 4,
        paddingLeft: 16,
        paddingRight: 16,
        paddingTop: 8,
        paddingBottom: 8,
      }}
    >
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <View layout={{ flex: 1, height: 1 }} style={{ background: theme.separator }} />
        {props.icon === undefined ? null : (
          <Icon name={props.icon} size={12} color={theme.iconSubtle} />
        )}
        <ContextDividerLabel label={props.label} color={color} active={props.active === true} />
        <View layout={{ flex: 1, height: 1 }} style={{ background: theme.separator }} />
      </View>
      {props.children === undefined ? null : (
        <View layout={{ alignItems: "center" }}>{props.children}</View>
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

/** A same-harness model or effort change, under the message that made it. Shows only what changed. */
export function ThreadModelSwitchNote(props: {
  readonly environmentId: EnvironmentId;
  readonly modelSwitch: OrchestrationV2ModelSwitch;
}) {
  const theme = useTheme();
  const providers = useAtomValue(serverEnvironment.providersValueAtom(props.environmentId)) ?? [];
  const label = resolveModelSwitchLabel(props.modelSwitch, providers);
  if (label === null) return null;
  return (
    <Text fontSize={12} color={theme.muted} textAlign="end" layout={MODEL_SWITCH_NOTE_LAYOUT}>
      {label}
    </Text>
  );
}

const MODEL_SWITCH_NOTE_LAYOUT = { marginRight: 2 } as const;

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

/** Ends a thread whose next message goes to another provider, which gets the context handed over. */
export function PendingHandoffRow(props: {
  readonly environmentId: EnvironmentId;
  readonly endpoints: HandoffEndpoints;
}) {
  const m = useMessages();
  return <ThreadHandoffDivider {...props} label={m(msg("Context handoff pending"))} />;
}

/** Ends a thread that a fork was merged into, until the next message takes the context along. */
export function PendingMergeBackRow() {
  const m = useMessages();
  return (
    <ThreadContextDivider
      icon="arrow.triangle.merge"
      label={m(msg("Context merged back. Your next message will include it."))}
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
      <Text
        fontSize={12}
        color={theme.muted}
        numberOfLines={1}
        iosRenderer="label"
        layout={{ flexShrink: 1 }}
      >
        {label}
      </Text>
    </Pressable>
  );
}
