import { useAtomValue } from "@effect/atom-react";
import {
  connectionCatalogDisplayUrl,
  connectionDiagnosisText,
  type ConnectionDiagnosis,
  type EnvironmentConnectionPhase,
  type EnvironmentPresentation,
  hasRelayRoute,
  hasSavedBearerRoute,
  hostFreezeNotice,
  orchestrationProtocolCompatibilityError,
} from "@t3tools/client-runtime/connection";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { Discovery, relayOfflineReasonMessage } from "@t3tools/client-runtime/relay";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import { msg, type Msg } from "gt-i18n";
import { type ComponentRef, type Ref, useEffect, useEffectEvent, useRef, useState } from "react";
import { useNavigation } from "nitro-ui-navigation";
import { Text, TextInput, useKeyboardInset, View } from "nitro-ui-renderer";

import { m as mNow, type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { copyText, openUrl } from "../../platform/native.ts";
import {
  availableRelayEnvironmentsAtom,
  cloudAccountAtom,
  connectRelayEnvironment,
  relayEnvironmentDiscovery,
} from "../../state/cloud.ts";
import {
  connectExpectedPairingUrl,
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
import { pairAgainUrl } from "./pairing.ts";
import { openAccount } from "./T3ConnectProfilePage.tsx";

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

const RELAY_REMOVAL_ACCOUNT_NOTE: Record<Discovery.RelayEnvironmentRegistration, string | Msg> = {
  registered: msg`It stays on your ${{ connect: "T3 Connect" }} account and keeps its host space. Deregister it under ${{ account: "T3 Account" }} → ${{ connect: "T3 Connect" }} to free it.`,
  unregistered: msg`It's no longer on your ${{ connect: "T3 Connect" }} account.`,
  unknown: msg`This doesn't change your ${{ connect: "T3 Connect" }} account. To deregister it there, use ${{ account: "T3 Account" }} → ${{ connect: "T3 Connect" }}.`,
};

/** apps/mobile's onRemoveEnvironmentPress: confirms, and resolves whether it removed. */
export async function removeEnvironment(environmentId: EnvironmentId): Promise<boolean> {
  const presentation = appAtomRegistry.get(
    environmentPresentations.presentationAtom(environmentId),
  );
  if (presentation === null) return false;
  const name = presentation.entry.target.label;
  let removeIndex = 1;
  let choice: number;
  if (hasRelayRoute(presentation.entry)) {
    const registration = Discovery.relayEnvironmentRegistration(
      appAtomRegistry.get(relayEnvironmentDiscovery.stateValueAtom),
      environmentId,
    );
    const withAccount = registration !== "unregistered";
    removeIndex = withAccount ? 2 : 1;
    choice = await showAlert(
      mNow(msg("Remove from this device?")),
      `${mNow(msg`Forget ${{ name }} and its cached threads on this device.`)}\n\n${mNow(RELAY_REMOVAL_ACCOUNT_NOTE[registration])}`,
      [
        { title: mNow(msg("Cancel")), style: "cancel" },
        ...(withAccount ? [{ title: mNow(msg`Open ${{ account: "T3 Account" }}`) }] : []),
        { title: mNow(msg("Remove")), style: "destructive" },
      ],
    );
    if (withAccount && choice === 1) {
      openAccount();
      return false;
    }
  } else {
    choice = await showAlert(
      mNow(msg("Remove from this device?")),
      mNow(
        msg`Forget ${{ name }} and its cached threads on this device. Switch it off instead to keep it saved.`,
      ),
      [
        { title: mNow(msg("Cancel")), style: "cancel" },
        { title: mNow(msg("Remove")), style: "destructive" },
      ],
    );
  }
  if (choice !== removeIndex) return false;
  const result = await runAtomCommand(appAtomRegistry, environmentCatalog.remove, environmentId);
  return result._tag === "Success";
}

/**
 * Pairs with this environment again in place, from a code or a pasted pairing link. Any other
 * machine is refused before the code is spent.
 */
export function PairAgain(props: {
  readonly target: NonNullable<ConnectionDiagnosis["pairAgain"]>;
  readonly input: string;
  readonly onInput: (input: string) => void;
  /** The keyboard is up for this field, and can cover it. */
  readonly onKeyboardShown: () => void;
  readonly onPaired: () => void;
}) {
  const { target, input } = props;
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation();
  const [pairing, setPairing] = useState(false);
  const field = useRef<ComponentRef<typeof TextInput>>(null);
  const keyboard = useKeyboardInset();
  const reveal = useEffectEvent(() => {
    if (field.current?.isFocused === true) props.onKeyboardShown();
  });
  // Android leaves a field covered until the first letter. The page can scroll once the keyboard
  // rests; until then the inset changes on every frame.
  useEffect(() => {
    if (keyboard === 0) return;
    const timer = setTimeout(reveal, 80);
    return () => clearTimeout(timer);
  }, [keyboard]);
  const submit = async () => {
    if (pairing || input.trim() === "") return;
    setPairing(true);
    const result = await runAtomCommand(appAtomRegistry, connectExpectedPairingUrl, {
      pairingUrl: pairAgainUrl(target.host ?? "", input),
      expectedEnvironmentId: target.environmentId,
    });
    setPairing(false);
    if (result._tag === "Success") {
      props.onPaired();
      return;
    }
    if (!navigation.isFocused()) return;
    const error = squashAtomCommandFailure(result);
    void showAlert(
      mNow(msg("Could not connect")),
      error instanceof Error ? (errorDisplayMessage(error, mNow) ?? error.message) : String(error),
    );
  };
  return (
    <View layout={{ gap: 8, padding: 16 }}>
      <FormField
        inputRef={field}
        label={m(msg("Pairing code"))}
        placeholder={m(msg("Pairing code"))}
        defaultValue={input}
        onChange={props.onInput}
      />
      <Text fontSize={14} color={theme.muted} numberOfLines={0}>
        {m(
          msg`Create a pairing code on ${{ environment: target.label }}, in its Settings → Sharing & access or with \`t3 auth pairing create\`, and enter it here.`,
        )}
      </Text>
      <PillButton
        icon="link"
        title={pairing ? m(msg("Pairing…")) : m(msg("Pair again"))}
        tone="primary"
        onPress={() => void submit()}
      />
    </View>
  );
}

/** apps/mobile's ConnectionDiagnosisDetails: the hops, what to try, the facts and copy. */
export function ConnectionDiagnosisDetails(props: {
  readonly hostLabel: string;
  readonly diagnosis: ConnectionDiagnosis;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { diagnosis } = props;
  const mark = {
    ok: "checkmark.circle",
    failed: "xmark.circle",
    unchecked: "circle.dashed",
  } as const;
  return (
    <View layout={{ gap: 12 }}>
      <View layout={{ gap: 2 }}>
        {diagnosis.hops.map((hop) => {
          const color = hop.result === "failed" ? theme.danger : theme.muted;
          return (
            <View key={hop.hop} layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Icon name={mark[hop.result]} size={14} color={color} />
              <Text fontSize={14} color={color} layout={{ flexShrink: 1 }}>
                {hop.result === "failed"
                  ? m(msg`${{ hop: hop.label }} · Failed`)
                  : hop.result === "unchecked"
                    ? m(msg`${{ hop: hop.label }} · Not checked`)
                    : hop.label}
              </Text>
            </View>
          );
        })}
      </View>
      <View layout={{ gap: 2 }}>
        <Text fontSize={14} fontWeight="bold" color={theme.foreground}>
          {m(msg("What to try"))}
        </Text>
        {diagnosis.steps.map((step, index) => (
          <Text key={step} fontSize={14} color={theme.muted} numberOfLines={0}>
            {`${index + 1}. ${step}`}
          </Text>
        ))}
      </View>
      <Text fontSize={12} color={theme.muted} numberOfLines={0}>
        {diagnosis.facts.map(([label, value]) => `${label}: ${value}`).join("\n")}
      </Text>
      <PillButton
        icon="doc.on.doc"
        title={m(msg("Copy diagnostics"))}
        tone="secondary"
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
  readonly inputRef?: Ref<ComponentRef<typeof TextInput>>;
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
          {...(props.inputRef === undefined ? {} : { ref: props.inputRef })}
          defaultValue={props.defaultValue}
          placeholder={props.placeholder}
          verbatim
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
  /** An unsaved address, held by a page that can drop this row while it is scrolled away. */
  readonly draftUrl?: string | null;
  readonly onDraftUrl?: (url: string | null) => void;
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
  const urlInput = props.draftUrl ?? displayUrl;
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
      props.onDraftUrl?.(null);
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
          paddingRight: props.opensDetails ? 16 : 4,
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
              {status.diagnosis.retryAttempt !== null ? (
                <Text fontSize={12} color={theme.secondary}>
                  {m(msg`Retrying · attempt ${{ attempt: status.diagnosis.retryAttempt }}`)}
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
          />
        </Pressable>
        {props.opensDetails ? (
          <View
            layout={{ width: 1, height: 24 }}
            style={{ background: theme.iconMuted, opacity: 0.6 }}
          />
        ) : null}
        <Switch
          value={status.enabled}
          disabled={status.unsupported && !status.canRetry}
          onChange={(next) => setEnvironmentEnabled(environmentId, next)}
        />
        {!props.opensDetails ? (
          <Pressable
            onPress={props.onToggle}
            layout={{ minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center" }}
          >
            <Icon
              name={props.expanded ? "chevron.up" : "chevron.down"}
              size={12}
              color={theme.iconMuted}
            />
          </Pressable>
        ) : null}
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
              key={displayUrl}
              label="URL"
              placeholder="192.168.1.100:8080"
              defaultValue={urlInput}
              onChange={(url) => props.onDraftUrl?.(url)}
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
                  {m(msg("Save")).toUpperCase()}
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
  readonly opensDetails?: boolean;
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
        paddingRight: 16,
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
          />
        </Pressable>
      )}
      {props.opensDetails ? (
        <View
          layout={{ width: 1, height: 24 }}
          style={{ background: theme.iconMuted, opacity: 0.6 }}
        />
      ) : null}
      <Switch value={props.value} disabled={props.disabled} onChange={props.onValueChange} />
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
      {...(open === undefined ? {} : { onOpen: () => open(environmentId), opensDetails: true })}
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

function AvailableCloudRow(props: { readonly entry: AvailableRelay }) {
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
            <AvailableCloudRow key={entry.environment.environmentId} entry={entry} />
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
