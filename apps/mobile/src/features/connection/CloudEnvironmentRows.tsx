import { T, useGT, useMessages } from "gt-react-native";
import { Button } from "../../components/ui/Button";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { ConnectionTraceId } from "./ConnectionTraceId";
import { useAuth } from "@clerk/expo";
import { SymbolView } from "../../components/ui/AppSymbol";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind, ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { hasSavedBearerRoute, type EnvironmentConnectionPhase } from "@t2code/client-runtime/connection";
import { type EnvironmentId, type EnvironmentMachineKind, type ExecutionEnvironmentDescriptor, resolveEnvironmentMachineKind } from "@t2code/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";
import { Pressable, type TextLayoutEvent, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { cn } from "../../lib/cn";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import type { MarkedText } from "@t2code/client-runtime/errors";
import type { ConnectedEnvironmentSummary } from "../../state/remote-runtime-types";
import { serverEnvironment } from "../../state/server";
import { environmentPresentations } from "../../state/presentation";
import { availableCloudEnvironmentPresentation } from "../cloud/cloudEnvironmentPresentation";
import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { ConnectionStatusDot } from "./ConnectionStatusDot";
import { useConnectionDiagnosis } from "./ConnectionDiagnosisDetails";
import { environmentStatusText } from "./environmentStatusText";
import { type RelayEnvironmentView, useConnectionController } from "./useConnectionController";

interface CloudEnvironmentRowsProps {
  readonly connectedCloudEnvironments: ReadonlyArray<ConnectedEnvironmentSummary>;
  readonly onOpenEnvironment?: (environmentId: EnvironmentId) => void;
  readonly onSetEnvironmentEnabled: (environmentId: EnvironmentId, enabled: boolean) => void;
  readonly onSetEnvironmentPinned?: (environmentId: EnvironmentId, pinned: boolean) => void;
  readonly onRemoveEnvironment: (environmentId: EnvironmentId) => void;
  readonly showcaseAvailableEnvironments?: ReadonlyArray<RelayEnvironmentView>;
  readonly showcaseSignedIn?: boolean;
  /**
   * Hide the "T2 Connect" section title + refresh button for hosts that
   * provide their own chrome (the onboarding sheet's native header and
   * pull-to-refresh).
   */
  readonly showHeader?: boolean;
}

/**
 * "T2 Connect" section: every environment published to the signed-in account,
 * with connect switches, availability status, refresh, and loading/error
 * states. Shared between the Settings environments screen and the T2 Connect
 * onboarding sheet.
 *
 * Already-connected relay environments render even without cloud config or a
 * signed-in account — they are registered on this device and must stay
 * reachable and removable. Only discovery (the available list, refresh, and
 * its errors) requires a signed-in session.
 */
export function CloudEnvironmentRows(props: CloudEnvironmentRowsProps) {
  // Showcase lacks ClerkProvider; use fixture auth state to avoid a throwing useAuth call.
  if (props.showcaseSignedIn !== undefined) {
    return props.showcaseSignedIn ? <CloudEnvironmentRowsContent {...props} /> : null;
  }
  // No cloud config means no `ClerkProvider` either, so `useAuth` would throw.
  if (!hasCloudPublicConfig()) {
    return <ConnectedOnlyCloudEnvironmentRows {...props} />;
  }
  return <SignedInCloudEnvironmentRows {...props} />;
}

function SignedInCloudEnvironmentRows(props: CloudEnvironmentRowsProps) {
  const { isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  if (!isSignedIn) return <ConnectedOnlyCloudEnvironmentRows {...props} />;
  return <CloudEnvironmentRowsContent {...props} />;
}

function ConnectedOnlyCloudEnvironmentRows(props: CloudEnvironmentRowsProps) {
  if (props.connectedCloudEnvironments.length === 0) return null;
  return <CloudEnvironmentRowsContent {...props} discoveryAvailable={false} />;
}

function CloudEnvironmentRowsContent(
  props: CloudEnvironmentRowsProps & { readonly discoveryAvailable?: boolean },
) {
  const gt = useGT();
  const controller = useConnectionController();
  const discoveryAvailable = props.discoveryAvailable ?? true;
  const availableCloudEnvironments = discoveryAvailable
    ? (props.showcaseAvailableEnvironments ?? controller.availableRelayEnvironments)
    : [];
  const [expandedErrorId, setExpandedErrorId] = useState<string | null>(null);
  const hasCloudRows =
    props.connectedCloudEnvironments.length > 0 || availableCloudEnvironments.length > 0;

  const handleConnectCloudEnvironment = (entry: RelayEnvironmentView) =>
    controller.connectRelayEnvironment(entry.environment);

  const discoveredDescriptors = new Map(
    controller.relayEnvironments.flatMap((entry) =>
      entry.status?.descriptor === undefined
        ? []
        : [[entry.environment.environmentId, entry.status.descriptor] as const],
    ),
  );

  const handleToggleCloudError = (environmentId: string) => {
    setExpandedErrorId((current) => (current === environmentId ? null : environmentId));
  };

  const showHeader = props.showHeader ?? true;

  return (
    <View collapsable={false} className={cn("gap-3", showHeader && "mt-5")}>
      {showHeader ? (
        <View className="flex-row items-center justify-between px-1">
          <Text className="text-sm font-t2-bold uppercase text-foreground-muted">T2 Connect</Text>
          {discoveryAvailable ? (
            <Pressable
              accessibilityRole="button"
              disabled={controller.relayDiscovery.isRefreshing}
              onPress={() => {
                void controller.refreshRelayEnvironments();
              }}
              className="h-9 w-9 items-center justify-center rounded-full bg-subtle active:opacity-70 disabled:opacity-50"
            >
              {controller.relayDiscovery.isRefreshing ? (
                <AppActivityIndicator colorClassName={"accent-icon"} size="small" />
              ) : (
                <SymbolView
                  name="arrow.clockwise"
                  size={14}
                  tintColorClassName={"accent-icon"}
                  type="monochrome"
                />
              )}
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {hasCloudRows ? (
        <View collapsable={false} className="overflow-hidden rounded-[24px] bg-grouped-card">
          {props.connectedCloudEnvironments.map((environment) => (
            <ConnectedCloudEnvironmentRow
              key={environment.environmentId}
              environment={environment}
              descriptor={discoveredDescriptors.get(environment.environmentId)}
              onSetEnabled={(enabled) =>
                props.onSetEnvironmentEnabled(environment.environmentId, enabled)
              }
              onSetPinned={
                props.onSetEnvironmentPinned
                  ? (pinned) => props.onSetEnvironmentPinned?.(environment.environmentId, pinned)
                  : undefined
              }
              onRemove={() => props.onRemoveEnvironment(environment.environmentId)}
              onOpen={
                props.onOpenEnvironment
                  ? () => props.onOpenEnvironment?.(environment.environmentId)
                  : undefined
              }
              errorExpanded={expandedErrorId === environment.environmentId}
              onToggleError={() => handleToggleCloudError(environment.environmentId)}
            />
          ))}
          {availableCloudEnvironments.map((environment) => (
            <CloudEnvironmentRow
              key={environment.environment.environmentId}
              environment={environment}
              onConnect={() => handleConnectCloudEnvironment(environment)}
              errorExpanded={expandedErrorId === environment.environment.environmentId}
              onToggleError={() => handleToggleCloudError(environment.environment.environmentId)}
            />
          ))}
        </View>
      ) : controller.relayDiscovery.isRefreshing ? (
        <View collapsable={false} className="items-center gap-3 rounded-[24px] bg-grouped-card p-6">
          <AppActivityIndicator colorClassName={"accent-icon"} />
          <Text className="text-center text-sm leading-normal text-foreground-muted">
            <T>Loading linked cloud environments.</T>
          </Text>
        </View>
      ) : controller.relayDiscovery.error ? null : (
        <View collapsable={false} className="rounded-[24px] bg-grouped-card p-5">
          <Text className="text-sm leading-normal text-foreground-muted">
            <T>No additional linked cloud environments.</T>
          </Text>
        </View>
      )}

      {discoveryAvailable &&
      controller.relayDiscovery.error &&
      !controller.relayDiscovery.isRefreshing ? (
        <View collapsable={false} className="gap-3 rounded-[24px] bg-grouped-card p-5">
          <Text className="text-base font-t2-bold text-foreground">
            {gt`Could not load ${{ product: "T2 Connect" }} environments`}
          </Text>
          <Text className="text-sm text-foreground-muted">{controller.relayDiscovery.error}</Text>
          {controller.relayDiscovery.errorTraceId ? (
            <CopyTraceIdButton traceId={controller.relayDiscovery.errorTraceId} />
          ) : null}
          <Button
            label={gt`Try again`}
            tone="secondary"
            onPress={() => {
              void controller.refreshRelayEnvironments();
            }}
          />
        </View>
      ) : null}
    </View>
  );
}

function ConnectedCloudEnvironmentRow(props: {
  readonly environment: ConnectedEnvironmentSummary;
  readonly descriptor: ExecutionEnvironmentDescriptor | undefined;
  readonly errorExpanded: boolean;
  readonly onSetEnabled: (enabled: boolean) => void;
  readonly onSetPinned?: ((pinned: boolean) => void) | undefined;
  readonly onRemove: () => void;
  readonly onOpen?: (() => void) | undefined;
  readonly onToggleError: () => void;
}) {
  const gt = useGT();
  const serverConfig = useAtomValue(
    serverEnvironment.configValueAtom(props.environment.environmentId),
  );
  const unsupported = props.environment.connectionState === "unsupported";
  const presentation = useAtomValue(
    environmentPresentations.presentationAtom(props.environment.environmentId),
  );
  const canRetry = presentation !== null && hasSavedBearerRoute(presentation.entry);
  const enabled = props.environment.isEnabled && !unsupported;
  const { diagnosis } = useConnectionDiagnosis(props.environment.environmentId, presentation);
  const [lastDescriptor, setLastDescriptor] = useState(props.descriptor);
  if (props.descriptor !== undefined && props.descriptor !== lastDescriptor) {
    setLastDescriptor(props.descriptor);
  }
  return (
    <CloudEnvironmentRowShell
      opensDetails={props.onOpen !== undefined}
      onOpen={props.onOpen}
      onRemove={props.onRemove}
      connectionError={enabled || unsupported ? props.environment.connectionError : null}
      {...((enabled || unsupported) && props.environment.i18nConnectionError !== undefined
        ? { i18nConnectionError: props.environment.i18nConnectionError }
        : {})}
      connectionErrorTraceId={enabled ? props.environment.connectionErrorTraceId : null}
      connectionState={enabled || unsupported ? props.environment.connectionState : "available"}
      awaitingApproval={enabled && presentation?.connection.awaitingApproval === true}
      errorExpanded={props.errorExpanded}
      label={props.environment.environmentLabel}
      machine={resolveEnvironmentMachineKind(
        serverConfig ?? (lastDescriptor === undefined ? null : { environment: lastDescriptor }),
      )}
      onValueChange={props.onSetEnabled}
      pinned={props.environment.isPinned}
      onTogglePinned={
        props.onSetPinned ? () => props.onSetPinned?.(!props.environment.isPinned) : undefined
      }
      onToggleError={props.onToggleError}
      disabled={unsupported && !canRetry}
      {...(enabled || unsupported
        ? diagnosis
          ? { statusText: diagnosis.headline }
          : {}
        : { statusText: gt({ context: "environment is switched off" })`Off` })}
      value={enabled}
    />
  );
}

function CloudEnvironmentRow(props: {
  readonly environment: RelayEnvironmentView;
  readonly errorExpanded: boolean;
  readonly onConnect: () => void;
  readonly onToggleError: () => void;
}) {
  const m = useMessages();
  const presentation = availableCloudEnvironmentPresentation(
    {
      isStatusPending: props.environment.availability === "checking",
      status: props.environment.status,
      statusError: props.environment.error,
      statusErrorTraceId: props.environment.traceId,
    },
    m,
  );

  return (
    <CloudEnvironmentRowShell
      connectionError={presentation.connectionError}
      connectionErrorTraceId={presentation.connectionErrorTraceId}
      connectionState={presentation.connectionState}
      errorExpanded={props.errorExpanded}
      label={props.environment.environment.label}
      machine={resolveEnvironmentMachineKind(
        props.environment.status?.descriptor === undefined
          ? null
          : { environment: props.environment.status.descriptor },
      )}
      onValueChange={(enabled) => {
        if (enabled) {
          props.onConnect();
        }
      }}
      onToggleError={props.onToggleError}
      disabled={presentation.connectionState === "unsupported"}
      statusText={presentation.statusText}
      value={false}
    />
  );
}

function CloudEnvironmentRowShell(props: {
  readonly opensDetails?: boolean;
  readonly onOpen?: (() => void) | undefined;
  readonly onRemove?: (() => void) | undefined;
  readonly connectionError: string | null;
  readonly i18nConnectionError?: MarkedText;
  readonly connectionErrorTraceId: string | null;
  readonly connectionState: EnvironmentConnectionPhase;
  /** Waiting on the host to approve this device: say so plainly, not as a failure. */
  readonly awaitingApproval?: boolean;
  readonly disabled?: boolean;
  readonly errorExpanded: boolean;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
  readonly onToggleError: () => void;
  readonly onValueChange: (enabled: boolean) => void;
  readonly pinned?: boolean;
  readonly onTogglePinned?: (() => void) | undefined;
  readonly statusText?: string;
  readonly value: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const isRetrying =
    props.connectionState === "connecting" || props.connectionState === "reconnecting";
  const shouldPulse = isRetrying;
  const statusText =
    props.statusText ??
    environmentStatusText(
      {
        phase: props.connectionState,
        error: props.connectionError,
        ...(props.i18nConnectionError === undefined
          ? {}
          : { i18nError: props.i18nConnectionError }),
        traceId: props.connectionErrorTraceId,
        ...(props.awaitingApproval ? { awaitingApproval: true as const } : {}),
      },
      m,
    );
  const statusClassName =
    props.connectionError && props.connectionState !== "unsupported" && !props.awaitingApproval
      ? "text-danger-foreground"
      : "text-foreground-muted";
  const [errorMeasurement, setErrorMeasurement] = useState<{
    readonly text: string;
    readonly lineCount: number;
  } | null>(null);
  const errorTraceId = props.connectionErrorTraceId;
  const measuredErrorText = errorTraceId
    ? `${statusText} ${gt`Trace ID:`} ${errorTraceId}`
    : statusText;
  const errorLineCount =
    errorMeasurement?.text === measuredErrorText ? errorMeasurement.lineCount : 0;
  const errorCanExpand = props.connectionError !== null && errorLineCount > 1;
  const isErrorExpanded = errorCanExpand && props.errorExpanded;
  const StatusContainer = errorCanExpand ? Pressable : View;
  const ContentContainer = props.onOpen || props.onRemove ? Pressable : View;
  const onMeasuredErrorTextLayout = (event: TextLayoutEvent) => {
    if (!props.connectionError) {
      return;
    }
    const nextLineCount = event.nativeEvent.lines.length;
    setErrorMeasurement((currentMeasurement) =>
      currentMeasurement?.text === measuredErrorText &&
      currentMeasurement.lineCount === nextLineCount
        ? currentMeasurement
        : { text: measuredErrorText, lineCount: nextLineCount },
    );
  };
  const rowActionLabel = props.onOpen
    ? gt`Manage ${{ environment: props.label }}`
    : props.onRemove
      ? gt`Remove ${{ environment: props.label }} from this device`
      : undefined;
  return (
    <View collapsable={false} className="flex-row items-center gap-3 bg-grouped-card px-4 py-3.5">
      <ContentContainer
        className="min-w-0 flex-1 gap-0.5 active:opacity-70"
        accessibilityHint={props.onRemove ? gt`Long press to remove from this device` : undefined}
        accessibilityRole={props.onOpen ? "button" : undefined}
        accessibilityLabel={rowActionLabel}
        onPress={props.onOpen}
        onLongPress={props.onRemove}
      >
        <View className="min-w-0 flex-row items-center gap-2">
          <ConnectionStatusDot state={props.connectionState} pulse={shouldPulse} size={7} />
          <EnvironmentMachineSymbol
            kind={props.machine}
            size={14}
            tintColorClassName="accent-foreground-muted"
          />
          <Text
            className="min-w-0 flex-shrink text-base font-t2-bold leading-snug text-foreground"
            numberOfLines={1}
          >
            {props.label}
          </Text>
        </View>
        {props.connectionError ? (
          <Text
            aria-hidden
            pointerEvents="none"
            onTextLayout={onMeasuredErrorTextLayout}
            className={cn("absolute inset-x-0 -z-[1] text-xs opacity-0", statusClassName)}
          >
            {measuredErrorText}
          </Text>
        ) : null}
        <StatusContainer
          {...(errorCanExpand
            ? { accessibilityRole: "button" as const, onPress: props.onToggleError }
            : {})}
          className="min-w-0 flex-row items-start gap-1"
        >
          <Text
            className={cn("min-w-0 flex-1 text-xs", statusClassName)}
            numberOfLines={isErrorExpanded ? undefined : 1}
          >
            {statusText}
            {errorTraceId ? (
              <ConnectionTraceId
                traceId={errorTraceId}
                tone={
                  props.connectionError && props.connectionState !== "unsupported"
                    ? "danger"
                    : "muted"
                }
                activation="longPress"
              />
            ) : null}
          </Text>
          {errorCanExpand ? (
            <SymbolView
              name="chevron.down"
              size={10}
              tintColorClassName={"accent-chevron"}
              type="monochrome"
              style={{
                marginTop: 3,
                transform: [{ rotate: isErrorExpanded ? "180deg" : "0deg" }],
              }}
            />
          ) : null}
        </StatusContainer>
      </ContentContainer>
      {props.onTogglePinned ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            props.pinned
              ? gt`Unpin ${{ environment: props.label }}`
              : gt`Pin ${{ environment: props.label }}`
          }
          accessibilityState={{ selected: props.pinned === true }}
          onPress={props.onTogglePinned}
          className="min-h-10 min-w-10 items-center justify-center rounded-xl active:opacity-65"
        >
          <SymbolView
            name="pin"
            size={15}
            tintColorClassName={props.pinned ? "accent-foreground" : "accent-icon-muted"}
            type="monochrome"
          />
        </Pressable>
      ) : null}
      {props.opensDetails ? <View className="h-6 w-px bg-icon-muted opacity-60" /> : null}
      <ThemedSwitch
        accessibilityLabel={gt`Enable ${{ environment: props.label }}`}
        style={{ alignSelf: "center" }}
        disabled={props.disabled}
        onValueChange={props.onValueChange}
        value={props.value}
      />
    </View>
  );
}

function CopyTraceIdButton(props: { readonly traceId: string }) {
  const gt = useGT();
  return (
    <Button
      label={gt`Copy trace ID`}
      tone="secondary"
      onPress={() => {
        copyTextWithHaptic(props.traceId, { target: "connection-trace-id" });
      }}
      icon="doc.on.doc"
    />
  );
}
