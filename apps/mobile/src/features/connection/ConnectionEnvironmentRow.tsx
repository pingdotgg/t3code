import { errorDisplayMessage } from "@t2code/client-runtime/errors";
import { msg, useGT, useMessages } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { ConnectionTraceId } from "./ConnectionTraceId";
import { SymbolView } from "../../components/ui/AppSymbol";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t2code/contracts/server";
import { hasSavedBearerRoute, hostFreezeNotice } from "@t2code/client-runtime/connection";
import type { AtomCommandResult } from "@t2code/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, type EnvironmentId, resolveEnvironmentMachineKind } from "@t2code/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useState, useCallback } from "react";
import { Platform, Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { Button } from "../../components/ui/Button";
import { IconButton } from "../../components/ui/IconButton";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { cn } from "../../lib/cn";
import type { ConnectedEnvironmentSummary } from "../../state/remote-runtime-types";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { environmentPresentations } from "../../state/presentation";
import { ConnectionDiagnosisDetails, useConnectionDiagnosis } from "./ConnectionDiagnosisDetails";
import { ConnectionFormField } from "./ConnectionFormField";
import { ConnectionStatusDot } from "./ConnectionStatusDot";
import { environmentStatusText } from "./environmentStatusText";
import type { MessageResolver } from "../../i18n/messages";

function connectionStatusLabel(
  environment: ConnectedEnvironmentSummary,
  resolve: MessageResolver,
): string | null {
  if (!environment.isEnabled && environment.connectionState !== "unsupported") {
    return resolve(msg({ context: "environment is switched off" })`Off`);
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
    resolve,
  );
}

export function ConnectionEnvironmentRow(props: {
  readonly environment: ConnectedEnvironmentSummary;
  readonly expanded: boolean;
  readonly opensDetails?: boolean;
  readonly onToggle: () => void;
  readonly onReconnect: (environmentId: EnvironmentId) => void;
  readonly onRemove: (environmentId: EnvironmentId) => void;
  readonly onSetEnabled: (environmentId: EnvironmentId, enabled: boolean) => void;
  readonly onSetPinned?: (environmentId: EnvironmentId, pinned: boolean) => void;
  readonly draftUrl?: string | undefined;
  readonly onDraftUrlChange?: (environmentId: EnvironmentId, url: string | undefined) => void;
  readonly onRename?: (environmentId: EnvironmentId) => void;
  readonly onUpdate: (
    environmentId: EnvironmentId,
    updates: { readonly label?: string; readonly displayUrl: string },
  ) => Promise<AtomCommandResult<unknown, unknown>>;
}) {
  const gt = useGT();
  const m = useMessages();
  const [localUrl, setLocalUrl] = useState(props.environment.displayUrl);
  const [label, setLabel] = useState(props.environment.environmentLabel);
  const url = props.draftUrl ?? localUrl;
  const setUrl = (nextUrl: string) => {
    setLocalUrl(nextUrl);
    props.onDraftUrlChange?.(props.environment.environmentId, nextUrl);
  };
  const serverConfig = useAtomValue(
    serverEnvironment.configValueAtom(props.environment.environmentId),
  );
  const unsupported = props.environment.connectionState === "unsupported";
  const presentation = useAtomValue(
    environmentPresentations.presentationAtom(props.environment.environmentId),
  );
  const canRetry = presentation !== null && hasSavedBearerRoute(presentation.entry);
  const { diagnosis } = useConnectionDiagnosis(props.environment.environmentId, presentation);
  const enabled = props.environment.isEnabled && !unsupported;
  const statusLabel = connectionStatusLabel(props.environment, m);
  const statusTraceId = enabled ? props.environment.connectionErrorTraceId : null;
  const hasConnectionFailure = enabled && props.environment.connectionError !== null;
  const freeze = enabled
    ? hostFreezeNotice(props.environment.environmentLabel, serverConfig?.lastEventLoopStall, m)
    : null;
  const isRetrying =
    enabled &&
    (props.environment.connectionState === "connecting" ||
      props.environment.connectionState === "reconnecting");
  const sessionState = useAtomValue(
    environmentSession.sessionStateValueAtom(props.environment.environmentId),
  );
  const canRename =
    props.environment.connectionState === "connected" &&
    Boolean(
      sessionState?.authenticated && sessionState.scopes?.includes(AuthOrchestrationOperateScope),
    );
  const handleSave = useCallback(async () => {
    const trimmedUrl = url.trim();
    const result = await props.onUpdate(props.environment.environmentId, {
      label: label.trim(),
      displayUrl: trimmedUrl,
    });
    if (AsyncResult.isSuccess(result)) {
      setLabel(label.trim());
      setLocalUrl(trimmedUrl);
      props.onDraftUrlChange?.(props.environment.environmentId, undefined);
      props.onToggle();
      return;
    }
    const error = Cause.squash(result.cause);
    Dialog.alert(
      gt`Could not update environment`,
      error instanceof Error
        ? (errorDisplayMessage(error, m) ?? error.message)
        : gt`The environment could not be updated.`,
    );
  }, [label, url, props, gt, m]);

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
          onPress={props.onToggle}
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
              className="min-w-0 flex-shrink text-base font-t2-bold leading-snug text-foreground"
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
          {diagnosis ? (
            <>
              <Text className="text-xs text-danger-foreground">{diagnosis.headline}</Text>
              {diagnosis.retryAttempt !== null ? (
                <Text className="text-xs text-foreground-muted">
                  {gt`Retrying · attempt ${{ attempt: diagnosis.retryAttempt }}`}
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
              {`${freeze.title}. ${freeze.description}`}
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
            className="min-h-10 min-w-10 items-center justify-center rounded-xl active:opacity-65"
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
          accessibilityLabel={gt`Enable ${{ environment: props.environment.environmentLabel }}`}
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
            onPress={props.onToggle}
            style={{
              minWidth: 44,
              minHeight: 44,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <View className="flex-row items-center gap-2">
              {canRename && props.onRename ? (
                <Pressable
                  accessibilityLabel={gt`Rename ${{ environmentLabel: String(props.environment.environmentLabel) }}`}
                  accessibilityRole="button"
                  className="h-8 w-8 items-center justify-center rounded-full active:bg-subtle"
                  onPress={(event) => {
                    event.stopPropagation();
                    props.onRename?.(props.environment.environmentId);
                  }}
                >
                  <SymbolView
                    name="pencil"
                    size={13}
                    tintColorClassName="accent-icon-subtle"
                    type="monochrome"
                  />
                </Pressable>
              ) : null}
              <SymbolView
                name="chevron.down"
                size={12}
                tintColorClassName="accent-icon-subtle"
                type="monochrome"
                style={{ transform: [{ rotate: props.expanded ? "180deg" : "0deg" }] }}
              />
            </View>
          </Pressable>
        ) : null}
      </View>

      {/* Opens in place without a resize or fade: those animations held the details back for
          about half a second on slower Android phones. */}
      {props.expanded ? (
        <View className="gap-3 px-4 pb-4">
          {diagnosis ? (
            <ConnectionDiagnosisDetails
              hostLabel={props.environment.environmentLabel}
              diagnosis={diagnosis}
            />
          ) : null}
          {props.environment.isRelayManaged ? (
            <Text className="text-sm text-foreground-muted">
              {gt`Managed by ${{ product: "T2 Connect" }}. Tunnel details update automatically.`}
            </Text>
          ) : (
            <>
              <ConnectionFormField
                label={gt({ context: "noun, environment name field" })`Label`}
                autoCapitalize="words"
                autoCorrect={false}
                placeholder={gt`My MacBook`}
                value={label}
                onChangeText={setLabel}
              />

              <ConnectionFormField
                label="URL"
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                placeholder="192.168.1.100:8080"
                value={url}
                onChangeText={setUrl}
              />
            </>
          )}

          {Platform.OS === "android" ? (
            <View className="flex-row items-center justify-end gap-2">
              {props.environment.isRelayManaged ? null : (
                <View className="flex-1">
                  <Button
                    label={gt`Save`}
                    tone="primary"
                    fullWidth
                    onPress={() => {
                      void handleSave();
                    }}
                  />
                </View>
              )}
              <IconButton
                accessibilityLabel={gt`Reconnect environment`}
                icon="arrow.clockwise"
                variant="tonal"
                disabled={!enabled}
                onPress={() => props.onReconnect(props.environment.environmentId)}
              />
              <IconButton
                accessibilityLabel={gt`Remove environment`}
                icon="trash"
                variant="danger"
                onPress={() => props.onRemove(props.environment.environmentId)}
              />
            </View>
          ) : (
            <View className="flex-row justify-end gap-2">
              {props.environment.isRelayManaged ? null : (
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
                  <Text className="text-xs font-t2-bold tracking-[0.8px] text-primary-foreground">
                    {gt`Save`.toUpperCase()}
                  </Text>
                </Pressable>
              )}

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Reconnect environment`}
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
                accessibilityLabel={gt`Remove environment`}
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
