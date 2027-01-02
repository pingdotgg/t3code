import {
  availableCloudEnvironmentPresentation,
  cloudEnvironmentDiscoveryState,
} from "@t3tools/client-runtime/cloud-environment-presentation";
import { MACHINE_SYMBOLS } from "@t3tools/client-runtime/machine-symbols";
import { useAtomValue } from "@effect/atom-react";
import {
  connectionDotPhase,
  type EnvironmentConnectionPhase,
  type EnvironmentPresentation,
  hasSavedBearerRoute,
} from "@t3tools/client-runtime/connection";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { Discovery } from "@t3tools/client-runtime/relay";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { copyText } from "../../platform/native.ts";
import {
  availableRelayEnvironmentsAtom,
  cloudAccountAtom,
  connectRelayEnvironment,
  relayEnvironmentDiscovery,
} from "../../state/cloud.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { Switch } from "../../ui/Switch.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import {
  connectionDiagnosis,
  connectionState,
  environmentStatusText,
  phaseColor,
} from "./environmentStatus.ts";
import { setEnvironmentEnabled, setEnvironmentPinned } from "./environmentActions.ts";

function StatusDot(props: { readonly phase: EnvironmentConnectionPhase; readonly size?: number }) {
  const theme = useTheme();
  const size = props.size ?? 8;
  return (
    <View
      layout={{ width: size, height: size }}
      style={{ background: phaseColor(theme, props.phase), cornerRadius: size / 2 }}
    />
  );
}

export function PillButton(props: {
  readonly icon?: string;
  readonly title: string;
  readonly tone: "primary" | "secondary";
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const primary = props.tone === "primary";
  const color = primary ? theme.primaryForeground : theme.secondaryButtonForeground;
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        minHeight: 42,
        flexDirection: "row",
        gap: 6,
        alignItems: "center",
        justifyContent: "center",
        paddingLeft: 14,
        paddingRight: 14,
      }}
      style={{ background: primary ? theme.primary : theme.secondaryButton, cornerRadius: 14 }}
    >
      {props.icon === undefined ? null : <Icon name={props.icon} size={14} color={color} />}
      <Text fontSize={15} fontWeight="semibold" color={color}>
        {props.title}
      </Text>
    </Pressable>
  );
}

function useConnectionStatus(presentation: EnvironmentPresentation) {
  const environmentId = presentation.entry.target.environmentId;
  const m = useMessages();
  const state = connectionState(useAtomValue(environmentCatalog.stateAtom(environmentId)));
  const phase = presentation.connection.phase;
  const unsupported = phase === "unsupported";
  const enabled = presentation.entry.enabled && !unsupported;
  return {
    unsupported,
    enabled,
    diagnosis: connectionDiagnosis(presentation, state, m),
    canRetry: hasSavedBearerRoute(presentation.entry),
    dotPhase: enabled || unsupported ? phase : ("available" as const),
  };
}

function CloudRowShell(props: {
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
  readonly phase: EnvironmentConnectionPhase;
  readonly statusText: string;
  readonly failed: boolean;
  readonly traceId: string | null;
  readonly value: boolean;
  readonly disabled: boolean;
  /** Ignores taps while the switch already shows the new value. */
  readonly saving?: boolean;
  readonly onValueChange: (enabled: boolean) => void;
  readonly pinned?: boolean;
  readonly onTogglePinned?: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingLeft: 16,
        paddingRight: 16,
        paddingTop: 14,
        paddingBottom: 14,
      }}
      style={{ background: theme.groupedCard }}
    >
      <Pressable onPress={() => setExpanded((value) => !value)} layout={{ flex: 1, gap: 2 }}>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <StatusDot phase={props.phase} size={7} />
          <Icon name={MACHINE_SYMBOLS[props.machine]} size={14} color={theme.secondary} />
          <Text
            fontSize={16}
            fontWeight="bold"
            color={theme.foreground}
            numberOfLines={1}
            iosRenderer="core-text"
            layout={{ flexShrink: 1 }}
          >
            {props.label}
          </Text>
        </View>
        <Text
          fontSize={12}
          color={props.failed ? theme.danger : theme.secondary}
          {...(expanded ? { numberOfLines: 0 } : { numberOfLines: 1 })}
        >
          {props.traceId === null
            ? props.statusText
            : `${props.statusText} ${m(msg("Trace ID:"))} ${props.traceId}`}
        </Text>
      </Pressable>
      {props.onTogglePinned === undefined ? null : (
        <Pressable
          onPress={props.onTogglePinned}
          layout={{ minWidth: 40, minHeight: 40, alignItems: "center", justifyContent: "center" }}
        >
          <Icon
            name="pin"
            size={15}
            color={props.pinned === true ? theme.foreground : theme.iconMuted}
          />
        </Pressable>
      )}
      <Switch
        value={props.value}
        disabled={props.disabled}
        saving={props.saving === true}
        accessibilityTitle={props.label}
        onChange={props.onValueChange}
      />
    </View>
  );
}

function ConnectedCloudRow({ presentation }: { readonly presentation: EnvironmentPresentation }) {
  const m = useMessages();
  const environmentId = presentation.entry.target.environmentId;
  const status = useConnectionStatus(presentation);
  const connection = presentation.connection;
  const live = status.enabled || status.unsupported;
  const awaitingApproval = status.enabled && connection.awaitingApproval === true;
  const expectedOffline = status.enabled && connection.expectedOffline === true;
  const statusText = !live
    ? m(msg({ context: "environment is switched off" })`Off`)
    : status.diagnosis !== null && !expectedOffline
      ? status.diagnosis.headline
      : environmentStatusText(
          {
            ...connection,
            ...(awaitingApproval ? { awaitingApproval: true as const } : {}),
          },
          m,
        );
  return (
    <CloudRowShell
      label={presentation.entry.target.label}
      machine={resolveEnvironmentMachineKind(presentation.serverConfig)}
      phase={live ? connectionDotPhase(connection) : "available"}
      statusText={statusText}
      failed={
        live &&
        connection.error !== null &&
        connection.phase !== "unsupported" &&
        !awaitingApproval &&
        !expectedOffline
      }
      traceId={status.enabled && !expectedOffline ? connection.traceId : null}
      value={status.enabled}
      disabled={status.unsupported && !status.canRetry}
      onValueChange={(enabled) => setEnvironmentEnabled(environmentId, enabled)}
      pinned={presentation.entry.pinned === true}
      onTogglePinned={() => setEnvironmentPinned(environmentId, presentation.entry.pinned !== true)}
    />
  );
}

type AvailableRelay = Discovery.RelayDiscoveredEnvironment;

function AvailableCloudRow(props: { readonly entry: AvailableRelay }) {
  const m = useMessages();
  const { entry } = props;
  // Until the environment moves to the connected ones, or fails.
  const [connecting, setConnecting] = useState(false);
  const status = Option.getOrNull(entry.status);
  const failure = Option.getOrNull(entry.error);
  const presented = availableCloudEnvironmentPresentation(
    {
      isStatusPending: entry.availability === "checking",
      status,
      statusError: failure === null ? null : (errorDisplayMessage(failure, m) ?? failure.message),
      statusErrorTraceId: failure?.traceId ?? null,
    },
    m,
  );
  return (
    <CloudRowShell
      label={entry.environment.label}
      machine={resolveEnvironmentMachineKind(
        status?.descriptor === undefined ? null : { environment: status.descriptor },
      )}
      phase={presented.connectionState}
      statusText={presented.statusText}
      failed={presented.connectionError !== null && presented.connectionState !== "unsupported"}
      traceId={presented.connectionErrorTraceId}
      value={connecting}
      saving={connecting}
      disabled={presented.connectionState === "unsupported"}
      onValueChange={(enabled) => {
        if (!enabled || connecting) return;
        setConnecting(true);
        void connectRelayEnvironment(
          entry.environment.environmentId,
          entry.environment.label,
        ).catch((error: unknown) => {
          setConnecting(false);
          void showAlert(
            mNow(msg("Could not connect")),
            error instanceof Error ? error.message : String(error),
          );
        });
      }}
    />
  );
}

function Card(props: { readonly children: React.ReactNode; readonly padding?: number }) {
  const theme = useTheme();
  return (
    <View
      layout={{ overflow: "hidden", gap: 12, padding: props.padding ?? 0 }}
      style={{ background: theme.groupedCard, cornerRadius: 24 }}
    >
      {props.children}
    </View>
  );
}

/**
 * apps/mobile's CloudEnvironmentRows: this device's T3 Connect environments, and (signed in) the
 * account's other linked machines, each switched on to add it here.
 */
export function CloudEnvironmentRows(props: {
  readonly connected: ReadonlyArray<EnvironmentPresentation>;
}) {
  const theme = useTheme();
  const m = useMessages();
  const account = useAtomValue(cloudAccountAtom);
  const available = useAtomValue(availableRelayEnvironmentsAtom);
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const signedIn = account !== null;
  if (!signedIn && props.connected.length === 0) return null;
  const shown = signedIn ? available : [];
  const discoveryError = signedIn ? Option.getOrNull(discovery.error) : null;
  const hasRows = props.connected.length > 0 || shown.length > 0;
  const discoveryState = cloudEnvironmentDiscoveryState({
    hasRows,
    refreshing: discovery.refreshing,
    offline: signedIn && discovery.offline,
    hasError: discoveryError !== null,
  });
  return (
    <View layout={{ gap: 12 }}>
      {discoveryState === "rows" ? (
        <Card>
          {props.connected.map((presentation) => (
            <ConnectedCloudRow
              key={presentation.entry.target.environmentId}
              presentation={presentation}
            />
          ))}
          {shown.map((entry) => (
            <AvailableCloudRow key={entry.environment.environmentId} entry={entry} />
          ))}
        </Card>
      ) : discoveryState === "loading" ? (
        <Card padding={24}>
          <Text fontSize={14} color={theme.secondary} layout={{ alignSelf: "center" }}>
            {m(msg("Loading linked cloud environments."))}
          </Text>
        </Card>
      ) : discoveryState === "error" ? null : discoveryState === "offline" ? (
        <Card padding={20}>
          <Text fontSize={16} fontWeight="bold" color={theme.foreground}>
            {m(msg`Could not load ${{ product: "T3 Connect" }} environments`)}
          </Text>
          <Text fontSize={14} color={theme.secondary}>
            {m(msg("You appear to be offline."))}
          </Text>
          <PillButton
            title={m(msg("Try again"))}
            tone="secondary"
            onPress={() =>
              void runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.refresh, undefined)
            }
          />
        </Card>
      ) : (
        <Card padding={20}>
          <Text fontSize={14} color={theme.secondary}>
            {m(msg("No additional linked cloud environments."))}
          </Text>
        </Card>
      )}
      {discoveryError !== null && !discovery.refreshing ? (
        <Card padding={20}>
          <Text fontSize={16} fontWeight="bold" color={theme.foreground}>
            {m(msg`Could not load ${{ product: "T3 Connect" }} environments`)}
          </Text>
          <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
            {errorDisplayMessage(discoveryError, m) ?? discoveryError.message}
          </Text>
          {discoveryError.traceId ? (
            <PillButton
              icon="doc.on.doc"
              title={m(msg("Copy trace ID"))}
              tone="secondary"
              onPress={() => copyText(discoveryError.traceId!)}
            />
          ) : null}
          <PillButton
            title={m(msg("Try again"))}
            tone="secondary"
            onPress={() =>
              void runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.refresh, undefined)
            }
          />
        </Card>
      ) : null}
    </View>
  );
}
