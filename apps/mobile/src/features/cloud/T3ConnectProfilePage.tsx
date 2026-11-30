import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useAtomValue } from "@effect/atom-react";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { findErrorTraceId } from "@t3tools/client-runtime/errors";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { MenuAction } from "@react-native-menu/menu";
import type { EnvironmentId } from "@t3tools/contracts";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { type ReactNode, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { RefreshControl } from "../../components/ui/RefreshControl";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { m, type MessageResolver } from "../../i18n/messages";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  deregisterManagedRelayEnvironmentCommand,
  useManagedRelayEnvironments,
} from "./managedRelayState";

const isManagedRelayRequestFailed = Schema.is(ManagedRelay.ManagedRelayRequestFailedError);

function linkedAtLabel(value: string, locale: string, resolve: MessageResolver): string {
  const linkedAt = new Date(value);
  return Number.isNaN(linkedAt.getTime())
    ? resolve(msg("Link date unavailable"))
    : resolve(
        msg("Linked {date}", {
          date: new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(linkedAt),
        }),
      );
}

function endpointLabel(
  environment: RelayClientEnvironmentRecord,
  resolve: MessageResolver,
): string {
  return environment.endpoint.providerKind === "cloudflare_tunnel"
    ? resolve(msg("Managed tunnel"))
    : resolve(msg("Activity publishing only"));
}

function confirmDeregister(environment: RelayClientEnvironmentRecord, onConfirm: () => void) {
  const title = m(msg("Deregister server?"));
  const message = m(
    msg(
      "“{environment}” will be removed from this account. {product} access will be revoked, any managed tunnel will be removed, and a host space will become available. Local connections on your devices are not changed.",
      { environment: environment.label, product: "T3 Connect" },
    ),
  );
  Dialog.confirm({
    title,
    message,
    confirmText: m(msg("Deregister")),
    destructive: true,
    onConfirm,
  });
}

export function T3ConnectProfilePage() {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const environmentsState = useManagedRelayEnvironments();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const pendingCleanup = AsyncResult.isSuccess(preferences)
    ? (preferences.value.pendingRelayCleanups ?? []).filter(
        (entry) => entry.accountId === environmentsState.accountId,
      )
    : [];
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const deregisterEnvironment = useAtomCommand(deregisterManagedRelayEnvironmentCommand, {
    reportFailure: false,
  });
  const refreshRelayEnvironments = useAtomCommand(relayEnvironmentDiscovery.refreshAfterMutation, {
    reportFailure: false,
  });
  const [deregisteringEnvironmentId, setDeregisteringEnvironmentId] =
    useState<EnvironmentId | null>(null);
  const mutationPendingRef = useRef(false);
  // Hide cached rows by linkedAt until refresh; re-linking changes linkedAt and restores visibility.
  const [removedEnvironments, setRemovedEnvironments] = useState<{
    readonly accountId: string | null;
    readonly linkedAtById: ReadonlyMap<EnvironmentId, string>;
  }>({ accountId: null, linkedAtById: new Map() });

  const handleDeregister = async (
    environment: Pick<RelayClientEnvironmentRecord, "environmentId" | "label" | "linkedAt">,
    retryCleanup = false,
  ) => {
    const accountId = environmentsState.accountId;
    if (!accountId || mutationPendingRef.current) return;

    mutationPendingRef.current = true;
    setDeregisteringEnvironmentId(environment.environmentId);
    const result = await deregisterEnvironment({
      accountId,
      environmentId: environment.environmentId,
      retryCleanup,
    });
    mutationPendingRef.current = false;
    setDeregisteringEnvironmentId(null);

    const savePendingCleanup = (pending: boolean) =>
      savePreferences({
        transform: (current) => {
          const remaining = (current.pendingRelayCleanups ?? []).filter(
            (entry) =>
              entry.accountId !== accountId || entry.environmentId !== environment.environmentId,
          );
          return {
            pendingRelayCleanups: pending
              ? [
                  ...remaining,
                  {
                    accountId,
                    environmentId: environment.environmentId,
                    label: environment.label,
                    linkedAt: environment.linkedAt,
                  },
                ]
              : remaining,
          };
        },
      });

    if (result._tag === "Success") {
      setRemovedEnvironments((current) => {
        const linkedAtById = new Map(current.accountId === accountId ? current.linkedAtById : []);
        linkedAtById.set(environment.environmentId, environment.linkedAt);
        return { accountId, linkedAtById };
      });
      environmentsState.refresh();
      void refreshRelayEnvironments();
      if (result.value.cleanup === "unconfirmed") {
        void savePendingCleanup(true);
        const cause = result.value.cause;
        const traceId = findErrorTraceId(cause);
        console.warn("[t3-connect] Server removed but deregistration cleanup is unconfirmed", {
          environmentId: environment.environmentId,
          traceId,
          cause,
        });
        const cleanupMessage = gt(
          "The server was removed from your account, but tunnel cleanup could not be confirmed. Retry to finish cleanup.",
        );
        Dialog.alert(
          gt("Server removed; cleanup unconfirmed"),
          traceId
            ? gt("{message}\n\nTrace ID: {traceId}", { message: cleanupMessage, traceId })
            : cleanupMessage,
          [
            { text: gt("Retry cleanup"), onPress: () => void handleDeregister(environment, true) },
            ...(traceId
              ? [
                  {
                    text: gt("Copy trace ID"),
                    onPress: () => copyTextWithHaptic(traceId, { target: "connection-trace-id" }),
                  },
                ]
              : []),
            { text: gt("OK"), style: "cancel" },
          ],
        );
      } else if (
        retryCleanup ||
        pendingCleanup.some((entry) => entry.environmentId === environment.environmentId)
      ) {
        void savePendingCleanup(false);
      }
      return;
    }
    if (isAtomCommandInterrupted(result)) return;

    const cause = squashAtomCommandFailure(result);
    if (retryCleanup && isManagedRelayRequestFailed(cause) && cause.status === 409) {
      void savePendingCleanup(false);
      setRemovedEnvironments((current) => {
        if (current.accountId !== accountId) return current;
        const linkedAtById = new Map(current.linkedAtById);
        linkedAtById.delete(environment.environmentId);
        return { accountId, linkedAtById };
      });
    }
    environmentsState.refresh();
    const message =
      cause instanceof Error
        ? (errorDisplayMessage(cause, m) ?? cause.message)
        : gt("Could not deregister the server.");
    const traceId = findErrorTraceId(cause);
    console.error("[t3-connect] Could not deregister environment", {
      environmentId: environment.environmentId,
      message,
      traceId,
      cause,
    });
    Dialog.alert(
      retryCleanup ? gt("Could not finish tunnel cleanup") : gt("Could not deregister server"),
      traceId ? gt("{message}\n\nTrace ID: {traceId}", { message, traceId }) : message,
      [
        ...(traceId
          ? [
              {
                text: gt("Copy trace ID"),
                onPress: () => copyTextWithHaptic(traceId, { target: "connection-trace-id" }),
              },
            ]
          : []),
        { text: gt("OK"), style: "cancel" },
      ],
    );
  };

  const removedEnvironmentLinkedAt =
    removedEnvironments.accountId === environmentsState.accountId
      ? removedEnvironments.linkedAtById
      : new Map<EnvironmentId, string>();
  const environments = (environmentsState.data ?? []).filter(
    (environment) =>
      removedEnvironmentLinkedAt.get(environment.environmentId) !== environment.linkedAt &&
      !pendingCleanup.some(
        (entry) =>
          entry.environmentId === environment.environmentId &&
          entry.linkedAt === environment.linkedAt,
      ),
  );
  const cleanupRows = pendingCleanup.filter(
    (entry) =>
      !environments.some((environment) => environment.environmentId === entry.environmentId),
  );
  const isInitialLoad =
    !environmentsState.accountId || (environmentsState.data === null && !environmentsState.error);
  const errorTraceId = environmentsState.errorTraceId;
  const environmentMenuActions = [
    {
      id: "deregister",
      title: gt("Deregister"),
      image: "trash",
      attributes: { destructive: true },
    },
  ] satisfies MenuAction[];

  return (
    <ScrollView
      className="flex-1 bg-clerk-page"
      contentContainerClassName="pb-8"
      contentInsetAdjustmentBehavior="automatic"
      refreshControl={
        <RefreshControl
          refreshing={environmentsState.isPending && environmentsState.data !== null}
          onRefresh={environmentsState.refresh}
        />
      }
    >
      <ClerkSectionHeader>{gt("Registered servers")}</ClerkSectionHeader>

      {environmentsState.error ? (
        <>
          <ClerkRow
            title={gt("Could not load {product} environments", { product: "T3 Connect" })}
            subtitle={environmentsState.error}
          />
          {errorTraceId ? (
            <ClerkButtonRow
              label={gt("Copy trace ID")}
              onPress={() => {
                copyTextWithHaptic(errorTraceId, { target: "connection-trace-id" });
              }}
            />
          ) : null}
        </>
      ) : isInitialLoad ? (
        <View className="flex-row items-center gap-3 px-6 py-4">
          <AppActivityIndicator colorClassName={"accent-clerk-foreground-muted"} size="small" />
          <Text className="text-base text-clerk-foreground-muted">
            <T>Loading environments</T>
          </Text>
        </View>
      ) : environments.length > 0 ? (
        environments.map((environment) => (
          <ClerkRow
            key={environment.environmentId}
            title={environment.label}
            subtitle={`${linkedAtLabel(environment.linkedAt, locale, m)} · ${endpointLabel(environment, m)}`}
            accessory={
              deregisteringEnvironmentId === environment.environmentId ? (
                <AppActivityIndicator
                  colorClassName={"accent-clerk-foreground-muted"}
                  size="small"
                />
              ) : (
                <View pointerEvents={deregisteringEnvironmentId === null ? "auto" : "none"}>
                  <Menu
                    actions={environmentMenuActions}
                    isAnchoredToRight
                    onPressAction={() =>
                      confirmDeregister(environment, () => void handleDeregister(environment))
                    }
                  >
                    <Pressable
                      accessibilityLabel={gt("Actions for {environment}", {
                        environment: environment.label,
                      })}
                      accessibilityRole="button"
                      disabled={deregisteringEnvironmentId !== null}
                      className="size-[30px] items-center justify-center active:opacity-60 disabled:opacity-50"
                    >
                      <View className="rotate-90">
                        <SymbolView
                          name="ellipsis"
                          size={18}
                          tintColorClassName={"accent-clerk-foreground-muted"}
                          type="monochrome"
                        />
                      </View>
                    </Pressable>
                  </Menu>
                </View>
              )
            }
          />
        ))
      ) : (
        <ClerkRow
          title={gt("No servers registered")}
          subtitle={gt("Link a server from its local Settings to reach it through {product}.", {
            product: "T3 Connect",
          })}
        />
      )}

      {cleanupRows.length > 0 ? (
        <>
          <ClerkSectionHeader>{gt("Server removed; cleanup unconfirmed")}</ClerkSectionHeader>
          {cleanupRows.map((environment) => (
            <View key={environment.environmentId}>
              <ClerkRow
                title={environment.label}
                subtitle={gt(
                  "The server was removed from your account, but tunnel cleanup could not be confirmed. Retry to finish cleanup.",
                )}
                accessory={
                  deregisteringEnvironmentId === environment.environmentId ? (
                    <AppActivityIndicator
                      colorClassName="accent-clerk-foreground-muted"
                      size="small"
                    />
                  ) : undefined
                }
              />
              <ClerkButtonRow
                label={gt("Retry cleanup")}
                disabled={deregisteringEnvironmentId !== null}
                onPress={() => void handleDeregister(environment, true)}
              />
            </View>
          ))}
        </>
      ) : null}

      <Text className="px-6 pt-6 text-xs leading-normal text-clerk-foreground-muted">
        <T>Connections on this device are managed in Settings.</T>
      </Text>
    </ScrollView>
  );
}

function ClerkSectionHeader(props: { readonly children: string }) {
  return (
    <Text className="min-h-4 border-b border-clerk-border px-6 pt-8 pb-4 text-xs font-medium tracking-[0.3px] text-clerk-foreground-muted uppercase">
      {props.children}
    </Text>
  );
}

function ClerkRow(props: {
  readonly title: string;
  readonly subtitle: string;
  readonly accessory?: ReactNode;
}) {
  return (
    <View
      collapsable={false}
      className="flex-row items-center gap-3 border-b border-clerk-border px-6 py-4"
    >
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="min-h-[22px] text-base text-clerk-foreground" numberOfLines={1}>
          {props.title}
        </Text>
        <Text className="min-h-5 text-sm text-clerk-foreground-muted" numberOfLines={2}>
          {props.subtitle}
        </Text>
      </View>
      {props.accessory}
    </View>
  );
}

function ClerkButtonRow(props: {
  readonly label: string;
  readonly onPress: () => void;
  readonly disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      disabled={props.disabled}
      className="border-b border-clerk-border px-6 py-4 active:opacity-60 disabled:opacity-50"
    >
      <Text className="text-base font-semibold text-clerk-foreground">{props.label}</Text>
    </Pressable>
  );
}
