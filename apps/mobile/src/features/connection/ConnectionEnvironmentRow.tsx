import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useGT, useMessages } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { ConnectionTraceId } from "./ConnectionTraceId";
import { SymbolView } from "../../components/ui/AppSymbol";
import { hasSavedBearerRoute, hostFreezeNotice } from "@t3tools/client-runtime/connection";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, resolveEnvironmentMachineKind } from "@t3tools/contracts";
import type { UiTranslator } from "@t3tools/shared/uiLocale";
import { useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { useState, type ReactNode } from "react";
import { Platform, Pressable, View } from "react-native";
import type { MessageResolver } from "../../i18n/messages";

import { AppText as Text } from "../../components/ui/AppText";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { Button } from "../../components/ui/Button";
import { IconButton } from "../../components/ui/IconButton";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { cn } from "../../lib/cn";
import type { ConnectedEnvironmentSummary } from "../../state/remote-runtime-types";
import { serverEnvironment } from "../../state/server";
import { environmentPresentations } from "../../state/presentation";
import { ConnectionDiagnosisDetails, useConnectionDiagnosis } from "./ConnectionDiagnosisDetails";
import { ConnectionFormField } from "./ConnectionFormField";
import { ConnectionStatusDot } from "./ConnectionStatusDot";
import { environmentStatusText } from "./environmentStatusText";
import { useUiTranslation } from "../../lib/useUiTranslation";

function connectionStatusLabel(
  environment: ConnectedEnvironmentSummary,
  t: UiTranslator,
  resolve: MessageResolver,
): string | null {
  if (!environment.isEnabled && environment.connectionState !== "unsupported") {
    return t("Off");
  }
  return environmentStatusText(
    {
      phase: environment.connectionState,
      error: environment.connectionError,
      ...(environment.i18nConnectionError === undefined
        ? {}
        : { i18nError: environment.i18nConnectionError }),
      traceId: environment.connectionErrorTraceId,
    },
    t,
    resolve,
  );
}

export function ConnectionEnvironmentRow(props: {
  readonly environment: ConnectedEnvironmentSummary;
  readonly expanded: boolean;
  readonly opensDetails?: boolean;
  readonly onToggle: () => void;
  readonly onEditName?: (() => void) | undefined;
  readonly nameEditor?: ReactNode;
  readonly onReconnect: (environmentId: EnvironmentId) => void;
  readonly onRemove: (environmentId: EnvironmentId) => void;
  readonly onSetEnabled: (environmentId: EnvironmentId, enabled: boolean) => void;
  readonly onSetPinned?: (environmentId: EnvironmentId, pinned: boolean) => void;
  readonly draftUrl?: string | undefined;
  readonly onDraftUrlChange?: (environmentId: EnvironmentId, url: string | undefined) => void;
  readonly onUpdate: (
    environmentId: EnvironmentId,
    updates: { readonly displayUrl: string },
  ) => Promise<AtomCommandResult<unknown, unknown>>;
}) {
  const t = useUiTranslation();
  const m = useMessages();
  const [localUrl, setLocalUrl] = useState(props.environment.displayUrl);
  const url = props.draftUrl ?? localUrl;
  const setUrl = (nextUrl: string) => {
    setLocalUrl(nextUrl);
    props.onDraftUrlChange?.(props.environment.environmentId, nextUrl);
  };
  const [editingRoute, setEditingRoute] = useState(false);
  const serverConfig = useAtomValue(
    serverEnvironment.configValueAtom(props.environment.environmentId),
  );
  const unsupported = props.environment.connectionState === "unsupported";
  const presentation = useAtomValue(
    environmentPresentations.presentationAtom(props.environment.environmentId),
  );
  const canRetry = presentation !== null && hasSavedBearerRoute(presentation.entry);
  const canEditRoute =
    !props.environment.isRelayManaged &&
    canRetry &&
    presentation?.entry.target._tag === "BearerConnectionTarget";
  const showRouteEditor = canEditRoute && editingRoute;
  const { diagnosis, state: connectionState } = useConnectionDiagnosis(
    props.environment.environmentId,
    presentation,
  );
  const enabled = props.environment.isEnabled && !unsupported;
  const awaitingApproval = enabled && presentation?.connection.awaitingApproval === true;
  const statusLabel = awaitingApproval
    ? environmentStatusText(presentation.connection, t, m)
    : connectionStatusLabel(props.environment, t, m);
  const statusTraceId = enabled ? props.environment.connectionErrorTraceId : null;
  const hasConnectionFailure =
    enabled && props.environment.connectionError !== null && !awaitingApproval;
  const freeze = enabled
    ? hostFreezeNotice(props.environment.environmentLabel, serverConfig?.lastEventLoopStall, m)
    : null;
  const isRetrying =
    enabled &&
    (props.environment.connectionState === "connecting" ||
      props.environment.connectionState === "reconnecting");
  const toggle = () => {
    setEditingRoute(false);
    props.onToggle();
  };
  const openRouteEditor = () => {
    setUrl(props.environment.displayUrl);
    setEditingRoute(true);
  };
  const edit = props.onEditName
    ? () => {
        setEditingRoute(false);
        props.onEditName?.();
      }
    : canEditRoute
      ? openRouteEditor
      : undefined;
  const handleSave = async () => {
    const trimmedUrl = url.trim();
    const result = await props.onUpdate(props.environment.environmentId, {
      displayUrl: trimmedUrl,
    });
    if (AsyncResult.isSuccess(result)) {
      setLocalUrl(trimmedUrl);
      props.onDraftUrlChange?.(props.environment.environmentId, undefined);
      toggle();
      return;
    }
    const error = Cause.squash(result.cause);
    Dialog.alert(
      t("Could not update environment"),
      error instanceof Error
        ? t(errorDisplayMessage(error, m) ?? error.message)
        : t("The environment could not be updated."),
    );
  };

  const gt = useGT();
  const editLabel = props.onEditName ? gt`Edit environment name` : t("Edit");
  const toggleLabel = props.opensDetails
    ? gt`Manage ${{ environment: props.environment.environmentLabel }}`
    : props.expanded
      ? gt`Collapse details for ${{ environment: props.environment.environmentLabel }}`
      : gt`Expand details for ${{ environment: props.environment.environmentLabel }}`;

  return (
    <View className="bg-grouped-card">
      <View className="flex-row items-center gap-3 px-4 py-3.5">
        <Pressable
          className="min-w-0 flex-1 gap-0.5 active:opacity-70"
          accessibilityRole="button"
          accessibilityLabel={toggleLabel}
          onPress={toggle}
        >
          <View className="flex-row items-center gap-1.5">
            <ConnectionStatusDot
              state={enabled || unsupported ? props.environment.connectionState : "available"}
              pulse={isRetrying}
              size={8}
            />
            <EnvironmentMachineSymbol
              kind={resolveEnvironmentMachineKind(serverConfig)}
              size={14}
              tintColorClassName="accent-foreground-muted"
            />
            <Text
              className="min-w-0 flex-shrink text-base font-t3-bold leading-snug text-foreground"
              numberOfLines={1}
            >
              {props.environment.environmentLabel}
            </Text>
          </View>
          {!props.environment.isRelayManaged && props.environment.displayUrl.trim() ? (
            <Text className="text-xs text-foreground-muted" numberOfLines={1}>
              {props.environment.displayUrl}
            </Text>
          ) : null}
          {diagnosis && !awaitingApproval ? (
            <>
              <Text
                className="text-xs text-danger-foreground"
                numberOfLines={props.expanded ? undefined : 1}
              >
                {t(diagnosis.headline)}
              </Text>
              {connectionState.attempt > 0 ? (
                <Text className="text-xs text-foreground-muted">
                  {t("Retrying · attempt {attempt}", { attempt: connectionState.attempt })}
                </Text>
              ) : null}
            </>
          ) : statusLabel ? (
            <Text
              className={cn(
                "text-xs",
                hasConnectionFailure ? "text-danger-foreground" : "text-foreground-muted",
              )}
              numberOfLines={props.expanded ? undefined : 1}
              selectable={props.expanded}
            >
              {statusLabel}
              {statusTraceId ? (
                <ConnectionTraceId
                  traceId={statusTraceId}
                  tone={hasConnectionFailure ? "danger" : "muted"}
                  activation="longPress"
                />
              ) : null}
            </Text>
          ) : null}
          {freeze ? (
            <Text
              className="text-xs text-warning-foreground"
              numberOfLines={props.expanded ? undefined : 1}
            >
              {`${t(freeze.title)}. ${t(freeze.description)}`}
            </Text>
          ) : null}
        </Pressable>

        {props.onSetPinned ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              props.environment.isPinned
                ? gt`Unpin ${{ environment: props.environment.environmentLabel }}`
                : gt`Pin ${{ environment: props.environment.environmentLabel }}`
            }
            accessibilityState={{ selected: props.environment.isPinned }}
            onPress={() =>
              props.onSetPinned?.(props.environment.environmentId, !props.environment.isPinned)
            }
            className="min-h-11 min-w-11 items-center justify-center rounded-xl active:opacity-65"
          >
            <SymbolView
              name="pin"
              size={15}
              tintColorClassName={
                props.environment.isPinned ? "accent-foreground" : "accent-icon-muted"
              }
              type="monochrome"
            />
          </Pressable>
        ) : null}

        {props.opensDetails ? <View className="h-6 w-px bg-icon-muted opacity-60" /> : null}
        <ThemedSwitch
          accessibilityLabel={t("Enable {environment}", {
            environment: props.environment.environmentLabel,
          })}
          style={{ alignSelf: "center" }}
          disabled={unsupported && !canRetry}
          onValueChange={(next) => props.onSetEnabled(props.environment.environmentId, next)}
          value={enabled}
        />
        {!props.opensDetails ? (
          <Pressable
            accessible={false}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            onPress={toggle}
            style={{
              minWidth: 44,
              minHeight: 44,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <SymbolView
              name="chevron.down"
              size={12}
              tintColorClassName="accent-icon-subtle"
              type="monochrome"
              style={{ transform: [{ rotate: props.expanded ? "180deg" : "0deg" }] }}
            />
          </Pressable>
        ) : null}
      </View>

      {/* Opens in place without a resize or fade: those animations held the details back for
          about half a second on slower Android phones. */}
      {props.expanded ? (
        <View className="gap-3 px-4 pb-4">
          {showRouteEditor ? null : props.nameEditor}
          {canEditRoute && props.nameEditor && !showRouteEditor ? (
            <View className="items-start">
              <Button
                label={gt`Edit connection URL`}
                size="compact"
                tone="text"
                onPress={openRouteEditor}
              />
            </View>
          ) : null}
          {diagnosis ? (
            <ConnectionDiagnosisDetails
              hostLabel={props.environment.environmentLabel}
              diagnosis={diagnosis}
            />
          ) : null}
          {props.environment.isRelayManaged ? (
            <Text className="text-sm text-foreground-muted">
              {t("Managed by T3 Connect. Tunnel details update automatically.")}
            </Text>
          ) : showRouteEditor ? (
            <ConnectionFormField
              label="URL"
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              placeholder="192.168.1.100:8080"
              value={url}
              onChangeText={setUrl}
            />
          ) : null}

          {Platform.OS === "android" ? (
            <View className="flex-row items-center justify-end gap-2">
              {showRouteEditor ? (
                <View className="flex-1">
                  <Button
                    label={t("Save")}
                    tone="primary"
                    fullWidth
                    onPress={() => {
                      void handleSave();
                    }}
                  />
                </View>
              ) : null}
              {edit ? (
                <IconButton
                  accessibilityLabel={editLabel}
                  icon="pencil"
                  variant="tonal"
                  onPress={edit}
                />
              ) : null}
              <IconButton
                accessibilityLabel={t("Reconnect environment")}
                icon="arrow.clockwise"
                variant="tonal"
                disabled={!enabled}
                onPress={() => props.onReconnect(props.environment.environmentId)}
              />
              <IconButton
                accessibilityLabel={t("Remove environment")}
                icon="trash"
                variant="danger"
                onPress={() => props.onRemove(props.environment.environmentId)}
              />
            </View>
          ) : (
            <View className="flex-row justify-end gap-2">
              {showRouteEditor ? (
                <Pressable
                  className="min-h-[42px] flex-1 flex-row items-center justify-center gap-1.5 rounded-[14px] bg-primary px-3.5 py-2.5 active:opacity-70"
                  onPress={handleSave}
                >
                  <SymbolView
                    name="checkmark"
                    size={13}
                    tintColorClassName="accent-primary-foreground"
                    type="monochrome"
                  />
                  <Text className="text-xs font-t3-bold tracking-[0.8px] uppercase text-primary-foreground">
                    {t("Save")}
                  </Text>
                </Pressable>
              ) : null}

              {edit ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={editLabel}
                  className="h-[42px] w-[42px] items-center justify-center rounded-[14px] border border-input-border bg-input active:opacity-70"
                  hitSlop={1}
                  onPress={edit}
                >
                  <SymbolView
                    name="pencil"
                    size={14}
                    tintColorClassName="accent-icon-subtle"
                    type="monochrome"
                  />
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("Reconnect environment")}
                accessibilityState={{ disabled: !enabled }}
                className="h-[42px] w-[42px] items-center justify-center rounded-[14px] border border-input-border bg-input active:opacity-70 disabled:opacity-40"
                disabled={!enabled}
                onPress={() => props.onReconnect(props.environment.environmentId)}
              >
                <SymbolView
                  name="arrow.clockwise"
                  size={14}
                  tintColorClassName="accent-icon-subtle"
                  type="monochrome"
                />
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("Remove environment")}
                className="h-[42px] w-[42px] items-center justify-center rounded-[14px] border border-danger-border bg-danger active:opacity-70"
                onPress={() => props.onRemove(props.environment.environmentId)}
              >
                <SymbolView
                  name="trash"
                  size={14}
                  tintColorClassName="accent-danger-foreground"
                  type="monochrome"
                />
              </Pressable>
            </View>
          )}
        </View>
      ) : null}
    </View>
  );
}
