import { useAtomValue } from "@effect/atom-react";
import {
  connectionCatalogDisplayUrl,
  connectionDiagnosisText,
  type ConnectionDiagnosis,
  type EnvironmentConnectionPhase,
  type EnvironmentPresentation,
  connectRemoval,
  hasConnectOwnedRoute,
  hasRelayRoute,
  hasSavedBearerRoute,
  hostFreezeNotice,
  orchestrationProtocolCompatibilityError,
} from "@t3tools/client-runtime/connection";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  Discovery,
  managedRelaySessionAtom,
  relayOfflineReasonMessage,
} from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type EnvironmentMachineKind,
  resolveEnvironmentMachineKind,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { m as mNow, type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { copyText, openUrl } from "../../platform/native.ts";
import {
  availableRelayEnvironmentsAtom,
  cloudAccountAtom,
  connectRelayEnvironment,
  deregisterRelayEnvironment,
  managedRelayQueries,
  relayEnvironmentDiscovery,
} from "../../state/cloud.ts";
import {
  environmentCatalog,
  environmentPresentations,
  updateBearerConnection,
} from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { Switch } from "./controls.tsx";
import {
  connectionDiagnosis,
  connectionState,
  environmentStatusText,
  phaseColor,
} from "./environmentStatus.ts";

export const MACHINE_SYMBOLS: Record<EnvironmentMachineKind, string> = {
  server: "server.rack",
  cloud: "cloud",
  linux: "terminal",
  desktop: "desktopcomputer",
  laptop: "laptopcomputer",
  "mac-mini": "macmini",
  "mac-studio": "macstudio",
};

export function StatusDot(props: {
  readonly phase: EnvironmentConnectionPhase;
  readonly size?: number;
}) {
  const theme = useTheme();
  const size = props.size ?? 8;
  return (
    <View
      layout={{ width: size, height: size }}
      style={{ background: phaseColor(theme, props.phase), cornerRadius: size / 2 }}
    />
  );
}

/** apps/mobile's useRetryEnvironment: a retry does nothing while the environment is switched off. */
export function reconnectEnvironment(environmentId: EnvironmentId): void {
  const entry = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
  void (entry?.enabled === false
    ? runAtomCommand(appAtomRegistry, environmentCatalog.setEnabled, {
        environmentId,
        enabled: true,
      })
    : runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, environmentId));
}

export function setEnvironmentEnabled(environmentId: EnvironmentId, enabled: boolean): void {
  void runAtomCommand(appAtomRegistry, environmentCatalog.setEnabled, { environmentId, enabled });
}

export function setEnvironmentPinned(environmentId: EnvironmentId, pinned: boolean): void {
  void runAtomCommand(appAtomRegistry, environmentCatalog.setPinned, { environmentId, pinned });
}

/**
 * apps/mobile's onRemoveEnvironmentPress: confirms, and resolves whether this device forgot the
 * environment. Removing it from T3 Connect resolves `false`: this device drops its T3 Connect
 * route once the refreshed listing no longer has it.
 */
// The registry refuses it for an environment that gained a T3 Connect route meanwhile.
async function removeLocally(environmentId: EnvironmentId): Promise<boolean> {
  const result = await runAtomCommand(appAtomRegistry, environmentCatalog.remove, environmentId, {
    reportFailure: false,
  });
  if (result._tag === "Success") return true;
  if (!isAtomCommandInterrupted(result)) {
    await showAlert(
      mNow(msg("An error occurred.")),
      errorDisplayMessage(squashAtomCommandFailure(result), mNow) ?? "",
      [{ title: mNow(msg("OK")), style: "cancel" }],
    );
  }
  return false;
}

export async function removeEnvironment(environmentId: EnvironmentId): Promise<boolean> {
  const presentation = appAtomRegistry.get(
    environmentPresentations.presentationAtom(environmentId),
  );
  if (presentation === null) return false;
  const name = presentation.entry.target.label;
  const discovery = appAtomRegistry.get(relayEnvironmentDiscovery.stateValueAtom);
  const removal = connectRemoval(presentation.entry, discovery);
  const cancel = { title: mNow(msg("Cancel")), style: "cancel" } as const;
  // Captured now, so a refresh while the alert is open cannot retarget the confirmation.
  const accountId = appAtomRegistry.get(managedRelaySessionAtom)?.accountId;
  const linkedAt = discovery.environments.get(environmentId)?.environment.linkedAt;
  if (
    removal === "unknown" ||
    (removal === "account" && (accountId === undefined || linkedAt === undefined))
  ) {
    // A local removal would delete its data and stop the account from adding it back.
    const choice = await showAlert(
      mNow(msg`Can't remove ${{ name }} right now`),
      mNow(
        msg`Removing it needs your ${{ connect: "T3 Connect" }} account. Sign in or reconnect, then try again. Switch it off to stop using it here.`,
      ),
      [cancel, { title: mNow(msg("Switch off")) }],
    );
    if (choice === 1) setEnvironmentEnabled(environmentId, false);
    return false;
  }
  if (removal === "account" && accountId !== undefined && linkedAt !== undefined) {
    // A machine saved over its own route can also be forgotten here, as before.
    const withLocal = !hasConnectOwnedRoute(presentation.entry);
    const choice = await showAlert(
      mNow(msg`Remove ${{ name }} from ${{ connect: "T3 Connect" }}?`),
      mNow(
        msg`This removes it from every device on your ${{ connect: "T3 Connect" }} account. Routes found or paired through ${{ connect: "T3 Connect" }} go with it. Other routes on this device stay.`,
      ),
      [
        cancel,
        ...(withLocal
          ? [{ title: mNow(msg("Remove from this device")), style: "destructive" as const }]
          : []),
        { title: mNow(msg`Remove from ${{ connect: "T3 Connect" }}`), style: "destructive" },
      ],
    );
    if (withLocal && choice === 1) return removeLocally(environmentId);
    if (choice !== (withLocal ? 2 : 1)) return false;
    const result = await runAtomCommand(appAtomRegistry, deregisterRelayEnvironment, {
      accountId,
      environmentId,
      linkedAt,
    });
    if (isAtomCommandInterrupted(result)) return false;
    // A failed request may still have removed it, so both lists reload either way.
    void runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.refreshAfterMutation, undefined);
    managedRelayQueries.refreshEnvironments(appAtomRegistry, accountId);
    if (result._tag === "Success") {
      if (!result.value) {
        await showAlert(
          mNow(msg("This list was out of date")),
          mNow(msg`${{ name }} was already removed or linked again.`),
          [{ title: mNow(msg("OK")), style: "cancel" }],
        );
      }
      return false;
    }
    await showAlert(
      mNow(msg`Could not remove ${{ name }} from ${{ connect: "T3 Connect" }}`),
      errorDisplayMessage(squashAtomCommandFailure(result)) ??
        mNow(msg("Check the list and try again if it is still there.")),
      [{ title: mNow(msg("OK")), style: "cancel" }],
    );
    return false;
  }
  const choice = await showAlert(
    mNow(msg("Remove from this device?")),
    mNow(
      msg`Forget ${{ name }} and its cached threads on this device. Switch it off instead to keep it saved.`,
    ),
    [cancel, { title: mNow(msg("Remove")), style: "destructive" }],
  );
  return choice === 1 && (await removeLocally(environmentId));
}

/** apps/mobile's ConnectionDiagnosisDetails: the hops, what to try, the facts and copy. */
export function ConnectionDiagnosisDetails(props: {
  readonly hostLabel: string;
  readonly diagnosis: ConnectionDiagnosis;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { diagnosis } = props;
  const mark = { ok: "✓", failed: "✕", unchecked: "–" } as const;
  return (
    <View layout={{ gap: 12 }}>
      <View layout={{ gap: 2 }}>
        {diagnosis.hops.map((hop) => (
          <Text
            key={hop.hop}
            fontSize={14}
            color={hop.result === "failed" ? theme.danger : theme.secondary}
          >
            {hop.result === "failed"
              ? m(msg`${{ mark: mark[hop.result] }}  ${{ hop: hop.label }} · Failed`)
              : hop.result === "unchecked"
                ? m(msg`${{ mark: mark[hop.result] }}  ${{ hop: hop.label }} · Not checked`)
                : `${mark[hop.result]}  ${hop.label}`}
          </Text>
        ))}
      </View>
      <View layout={{ gap: 2 }}>
        <Text fontSize={14} fontWeight="bold" color={theme.foreground}>
          {m(msg("What to try"))}
        </Text>
        {diagnosis.steps.map((step, index) => (
          <Text key={step} fontSize={14} color={theme.secondary} numberOfLines={0}>
            {`${index + 1}. ${step}`}
          </Text>
        ))}
      </View>
      <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
        {diagnosis.facts.map(([label, value]) => `${label}: ${value}`).join("\n")}
      </Text>
      <PillButton
        icon="doc.on.doc"
        title={m(msg("Copy diagnostics"))}
        tone="primary"
        onPress={() => copyText(connectionDiagnosisText(props.hostLabel, diagnosis))}
      />
      {diagnosis.moreInfoUrl ? (
        <PillButton
          icon="safari"
          title={m(msg("More info"))}
          tone="secondary"
          onPress={() => openUrl(diagnosis.moreInfoUrl!)}
        />
      ) : null}
    </View>
  );
}

function PillButton(props: {
  readonly icon?: string;
  readonly title: string;
  readonly tone: "primary" | "secondary";
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const primary = props.tone === "primary";
  const color = primary ? theme.primaryForeground : theme.foreground;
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
      style={{ background: primary ? theme.primary : theme.subtle, cornerRadius: 14 }}
    >
      {props.icon === undefined ? null : <Icon name={props.icon} size={14} color={color} />}
      <Text fontSize={15} fontWeight="semibold" color={color}>
        {props.title}
      </Text>
    </Pressable>
  );
}

function SquareButton(props: {
  readonly icon: string;
  readonly tone: "neutral" | "danger";
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const danger = props.tone === "danger";
  const disabled = props.disabled === true;
  return (
    <Pressable
      onPress={disabled ? () => undefined : props.onPress}
      layout={{
        width: 42,
        height: 42,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 1,
      }}
      style={{
        background: danger ? theme.dangerBackground : theme.groupedCard,
        borderColor: danger ? theme.dangerBorder : theme.inputBorder,
        cornerRadius: 14,
        opacity: disabled ? 0.4 : 1,
      }}
    >
      <Icon name={props.icon} size={14} color={danger ? theme.danger : theme.iconMuted} />
    </Pressable>
  );
}

function FormField(props: {
  readonly label: string;
  readonly placeholder: string;
  readonly defaultValue: string;
  readonly onChange: (text: string) => void;
}) {
  const theme = useTheme();
  return (
    <View layout={{ gap: 6 }}>
      <Text fontSize={13} color={theme.secondary}>
        {props.label}
      </Text>
      <View
        layout={{ paddingLeft: 12, paddingRight: 12, borderWidth: 1 }}
        style={{ background: theme.screen, borderColor: theme.inputBorder, cornerRadius: 12 }}
      >
        <TextInput
          defaultValue={props.defaultValue}
          placeholder={props.placeholder}
          onTextChanged={(change) => props.onChange(change.text)}
          layout={{ height: 42 }}
        />
      </View>
    </View>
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
    state,
    unsupported,
    enabled,
    diagnosis: connectionDiagnosis(presentation, state, m),
    canRetry: hasSavedBearerRoute(presentation.entry),
    dotPhase: enabled || unsupported ? phase : ("available" as const),
  };
}

/**
 * apps/mobile's ConnectionEnvironmentRow: status, the enable switch, and (expanded) the
 * diagnosis, label and URL fields, Save, Reconnect and Remove. With `opensDetails` the row opens
 * the environment's page instead of expanding.
 */
export function ConnectionEnvironmentRow(props: {
  readonly presentation: EnvironmentPresentation;
  readonly expanded: boolean;
  readonly opensDetails?: boolean;
  readonly onToggle: () => void;
  readonly onRemoved?: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { presentation } = props;
  const entry = presentation.entry;
  const environmentId = entry.target.environmentId;
  const label = entry.target.label;
  const displayUrl = connectionCatalogDisplayUrl(entry) ?? "";
  const relay = hasRelayRoute(entry);
  const [urlInput, setUrlInput] = useState(displayUrl);
  const status = useConnectionStatus(presentation);
  const connection = presentation.connection;
  const statusLabel =
    !entry.enabled && !status.unsupported
      ? m(msg({ context: "environment is switched off" })`Off`)
      : environmentStatusText(connection, m);
  const traceId = status.enabled ? connection.traceId : null;
  const failed = status.enabled && connection.error !== null;
  const freeze = status.enabled
    ? hostFreezeNotice(label, presentation.serverConfig?.lastEventLoopStall, m)
    : null;
  const machine = resolveEnvironmentMachineKind(presentation.serverConfig);

  const save = async () => {
    const result = await runAtomCommand(appAtomRegistry, updateBearerConnection, {
      environmentId,
      httpBaseUrl: urlInput.trim(),
    });
    if (result._tag === "Success") {
      props.onToggle();
      return;
    }
    const error = squashAtomCommandFailure(result);
    void showAlert(
      mNow(msg("Could not update environment")),
      error instanceof Error
        ? (errorDisplayMessage(error, mNow) ?? error.message)
        : mNow(msg("The environment could not be updated.")),
    );
  };

  return (
    <View style={{ background: theme.groupedCard }}>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          paddingLeft: 16,
          paddingRight: 4,
          paddingTop: 14,
          paddingBottom: 14,
        }}
      >
        <Pressable onPress={props.onToggle} layout={{ flex: 1, gap: 2 }}>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <StatusDot phase={status.dotPhase} />
            <Icon name={MACHINE_SYMBOLS[machine]} size={14} color={theme.secondary} />
            <Text
              fontSize={16}
              fontWeight="bold"
              color={theme.foreground}
              numberOfLines={1}
              iosRenderer="core-text"
              layout={{ flexShrink: 1 }}
            >
              {label}
            </Text>
          </View>
          {!relay && displayUrl.trim() !== "" ? (
            <Text fontSize={12} color={theme.secondary} numberOfLines={1} iosRenderer="core-text">
              {displayUrl}
            </Text>
          ) : null}
          {status.diagnosis !== null ? (
            <>
              <Text fontSize={12} color={theme.danger} numberOfLines={0}>
                {status.diagnosis.headline}
              </Text>
              {status.state.attempt > 0 ? (
                <Text fontSize={12} color={theme.secondary}>
                  {m(msg`Retrying · attempt ${{ attempt: status.state.attempt }}`)}
                </Text>
              ) : null}
            </>
          ) : statusLabel !== "" ? (
            <Text
              fontSize={12}
              color={failed ? theme.danger : theme.secondary}
              {...(props.expanded ? { numberOfLines: 0 } : { numberOfLines: 1 })}
            >
              {traceId === null ? statusLabel : `${statusLabel} ${m(msg("Trace ID:"))} ${traceId}`}
            </Text>
          ) : null}
          {freeze === null ? null : (
            <Text
              fontSize={12}
              color={theme.warningForeground}
              {...(props.expanded ? { numberOfLines: 0 } : { numberOfLines: 1 })}
            >
              {`${freeze.title}. ${freeze.description}`}
            </Text>
          )}
        </Pressable>
        <Pressable
          onPress={() => setEnvironmentPinned(environmentId, entry.pinned !== true)}
          layout={{ minWidth: 40, minHeight: 40, alignItems: "center", justifyContent: "center" }}
        >
          <Icon
            name="pin"
            size={15}
            color={entry.pinned === true ? theme.foreground : theme.iconMuted}
            opacity={entry.pinned === true ? 1 : 0.45}
          />
        </Pressable>
        <Switch
          value={status.enabled}
          disabled={status.unsupported && !status.canRetry}
          onChange={(next) => setEnvironmentEnabled(environmentId, next)}
        />
        <Pressable
          onPress={props.onToggle}
          layout={{ minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center" }}
        >
          <Icon
            name={
              props.opensDetails ? "chevron.right" : props.expanded ? "chevron.up" : "chevron.down"
            }
            size={12}
            color={theme.iconMuted}
          />
        </Pressable>
      </View>

      {props.expanded ? (
        <View layout={{ gap: 12, paddingLeft: 16, paddingRight: 16, paddingBottom: 16 }}>
          {status.diagnosis === null ? null : (
            <ConnectionDiagnosisDetails hostLabel={label} diagnosis={status.diagnosis} />
          )}
          {traceId === null || status.diagnosis !== null ? null : (
            <PillButton
              icon="doc.on.doc"
              title={m(msg("Copy trace ID"))}
              tone="secondary"
              onPress={() => copyText(traceId)}
            />
          )}
          {relay ? (
            <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
              {m(
                msg`Managed by ${{ product: "T3 Connect" }}. Tunnel details update automatically.`,
              )}
            </Text>
          ) : (
            <FormField
              label="URL"
              placeholder="192.168.1.100:8080"
              defaultValue={displayUrl}
              onChange={setUrlInput}
            />
          )}
          <View layout={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
            {relay ? null : (
              <Pressable
                onPress={() => void save()}
                layout={{
                  flex: 1,
                  minHeight: 42,
                  flexDirection: "row",
                  gap: 6,
                  alignItems: "center",
                  justifyContent: "center",
                }}
                style={{ background: theme.primary, cornerRadius: 14 }}
              >
                <Icon name="checkmark" size={13} color={theme.primaryForeground} />
                <Text fontSize={12} fontWeight="bold" color={theme.primaryForeground}>
                  {m(msg("Save")).toLocaleUpperCase()}
                </Text>
              </Pressable>
            )}
            <SquareButton
              icon="arrow.clockwise"
              tone="neutral"
              disabled={!status.enabled}
              onPress={() => reconnectEnvironment(environmentId)}
            />
            <SquareButton
              icon="trash"
              tone="danger"
              onPress={() =>
                void removeEnvironment(environmentId).then((removed) => {
                  if (removed) props.onRemoved?.();
                })
              }
            />
          </View>
        </View>
      ) : null}
    </View>
  );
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
  readonly onValueChange: (enabled: boolean) => void;
  readonly pinned?: boolean;
  readonly onTogglePinned?: () => void;
  readonly onOpen?: () => void;
  readonly chevron: "open" | "dimmed" | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const open = props.onOpen;
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingLeft: 16,
        paddingRight: 4,
        paddingTop: 14,
        paddingBottom: 14,
      }}
      style={{ background: theme.groupedCard }}
    >
      <Pressable
        onPress={open ?? (() => setExpanded((value) => !value))}
        layout={{ flex: 1, gap: 2 }}
      >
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
            opacity={props.pinned === true ? 1 : 0.45}
          />
        </Pressable>
      )}
      <Switch value={props.value} disabled={props.disabled} onChange={props.onValueChange} />
      {props.chevron === null ? null : (
        <Pressable
          onPress={open ?? (() => undefined)}
          layout={{ minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center" }}
          style={{ opacity: props.chevron === "open" ? 1 : 0.4 }}
        >
          <Icon name="chevron.right" size={12} color={theme.iconMuted} />
        </Pressable>
      )}
    </View>
  );
}

function ConnectedCloudRow(props: {
  readonly presentation: EnvironmentPresentation;
  readonly onOpen?: (environmentId: EnvironmentId) => void;
}) {
  const m = useMessages();
  const { presentation } = props;
  const environmentId = presentation.entry.target.environmentId;
  const status = useConnectionStatus(presentation);
  const connection = presentation.connection;
  const live = status.enabled || status.unsupported;
  const awaitingApproval = status.enabled && connection.awaitingApproval === true;
  const statusText = !live
    ? m(msg({ context: "environment is switched off" })`Off`)
    : status.diagnosis !== null
      ? status.diagnosis.headline
      : environmentStatusText(
          {
            ...connection,
            ...(awaitingApproval ? { awaitingApproval: true as const } : {}),
          },
          m,
        );
  const open = props.onOpen;
  return (
    <CloudRowShell
      label={presentation.entry.target.label}
      machine={resolveEnvironmentMachineKind(presentation.serverConfig)}
      phase={live ? connection.phase : "available"}
      statusText={statusText}
      failed={
        live && connection.error !== null && connection.phase !== "unsupported" && !awaitingApproval
      }
      traceId={status.enabled ? connection.traceId : null}
      value={status.enabled}
      disabled={status.unsupported && !status.canRetry}
      onValueChange={(enabled) => setEnvironmentEnabled(environmentId, enabled)}
      pinned={presentation.entry.pinned === true}
      onTogglePinned={() => setEnvironmentPinned(environmentId, presentation.entry.pinned !== true)}
      {...(open === undefined ? {} : { onOpen: () => open(environmentId) })}
      chevron={open === undefined ? null : "open"}
    />
  );
}

type AvailableRelay = Discovery.RelayDiscoveredEnvironment;

/** apps/mobile's availableCloudEnvironmentPresentation, for a linked machine not on this device. */
function availablePresentation(
  entry: AvailableRelay,
  resolve: MessageResolver,
): {
  readonly phase: EnvironmentConnectionPhase;
  readonly statusText: string;
  readonly error: string | null;
  readonly traceId: string | null;
} {
  const status = Option.getOrNull(entry.status);
  const compatibility =
    status?.descriptor === undefined
      ? null
      : orchestrationProtocolCompatibilityError(status.descriptor);
  if (compatibility !== null) {
    const message = errorDisplayMessage(compatibility, resolve) ?? compatibility.message;
    return { phase: "unsupported", statusText: message, error: message, traceId: null };
  }
  if (status?.status === "online") {
    return {
      phase: "available",
      statusText: resolve(msg("Available · Relay online")),
      error: null,
      traceId: null,
    };
  }
  if (status?.status === "offline") {
    const error =
      relayOfflineReasonMessage(status, resolve) ??
      status.error ??
      resolve(msg("Relay is offline."));
    return { phase: "error", statusText: error, error, traceId: status.traceId ?? null };
  }
  const failure = Option.getOrNull(entry.error);
  if (failure !== null) {
    const error = errorDisplayMessage(failure, resolve) ?? failure.message;
    return { phase: "error", statusText: error, error, traceId: failure.traceId ?? null };
  }
  return {
    phase: "available",
    statusText:
      entry.availability === "checking"
        ? resolve(msg("Available · Checking relay status..."))
        : resolve(msg("Available · Relay status unknown")),
    error: null,
    traceId: null,
  };
}

function AvailableCloudRow(props: { readonly entry: AvailableRelay; readonly chevron: boolean }) {
  const m = useMessages();
  const { entry } = props;
  const presented = availablePresentation(entry, m);
  const status = Option.getOrNull(entry.status);
  return (
    <CloudRowShell
      label={entry.environment.label}
      machine={resolveEnvironmentMachineKind(
        status?.descriptor === undefined ? null : { environment: status.descriptor },
      )}
      phase={presented.phase}
      statusText={presented.statusText}
      failed={presented.error !== null && presented.phase !== "unsupported"}
      traceId={presented.traceId}
      value={false}
      disabled={presented.phase === "unsupported"}
      onValueChange={(enabled) => {
        if (!enabled) return;
        void connectRelayEnvironment(
          entry.environment.environmentId,
          entry.environment.label,
        ).catch(
          (error: unknown) =>
            void showAlert(
              mNow(msg("Could not connect")),
              error instanceof Error ? error.message : String(error),
            ),
        );
      }}
      chevron={props.chevron ? "dimmed" : null}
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
  readonly onOpenEnvironment?: (environmentId: EnvironmentId) => void;
  readonly showHeader?: boolean;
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
  const showHeader = props.showHeader ?? true;
  return (
    <View layout={{ gap: 12, paddingTop: showHeader ? 20 : 0 }}>
      {showHeader ? (
        <Text fontSize={14} fontWeight="bold" color={theme.secondary} layout={{ paddingLeft: 4 }}>
          {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product name */}
          T3 CONNECT
        </Text>
      ) : null}
      {hasRows ? (
        <Card>
          {props.connected.map((presentation) => (
            <ConnectedCloudRow
              key={presentation.entry.target.environmentId}
              presentation={presentation}
              {...(props.onOpenEnvironment === undefined
                ? {}
                : { onOpen: props.onOpenEnvironment })}
            />
          ))}
          {shown.map((entry) => (
            <AvailableCloudRow
              key={entry.environment.environmentId}
              entry={entry}
              chevron={props.onOpenEnvironment !== undefined}
            />
          ))}
        </Card>
      ) : discovery.refreshing ? (
        <Card padding={24}>
          <Text fontSize={14} color={theme.secondary} layout={{ alignSelf: "center" }}>
            {m(msg("Loading linked cloud environments."))}
          </Text>
        </Card>
      ) : discoveryError !== null ? null : (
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
