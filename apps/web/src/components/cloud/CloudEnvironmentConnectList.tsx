import { findErrorTraceId, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  connectionErrorText,
  type ConnectionTarget,
  type EnvironmentConnectionPresentation,
  RelayConnectionRegistration,
  RelayConnectionTarget,
  orchestrationProtocolCompatibilityError,
} from "@t3tools/client-runtime/connection";
import type { LinkedEnvironment } from "@t3tools/client-runtime/live-agents";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  resolveEnvironmentMachineKind,
  type ServerConfig,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { T, useGT, useMessages } from "gt-react";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";

import { environmentCatalog } from "~/connection/catalog";
import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { cn } from "~/lib/utils";
import { relayEnvironmentDiscovery } from "~/state/relay";
import { useRelayEnvironmentDiscovery, useRetainedRelayEnvironments } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
import { ConnectionStatusDot } from "../ConnectionStatusDot";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "../settings/itemRows";
import { Checkbox } from "../ui/checkbox";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipTrigger, TooltipPopup } from "../ui/tooltip";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { presentSavedCloudEnvironmentConnection } from "./cloudEnvironmentConnectionPresentation";

function discoveredCompatibilityError(environment: LinkedEnvironment | undefined) {
  const descriptor = environment?.status?.descriptor;
  return descriptor ? orchestrationProtocolCompatibilityError(descriptor) : null;
}

export interface SavedCloudEnvironmentConnection {
  readonly environmentId: EnvironmentId;
  readonly entry: { readonly target: ConnectionTarget };
  readonly connection: EnvironmentConnectionPresentation;
  readonly relayManaged: boolean;
  readonly serverConfig?: Pick<ServerConfig, "environment"> | null;
}

function RemoteEnvironmentRowsSkeleton() {
  return (
    <div className={ITEM_ROW_CLASSNAME}>
      <div className={ITEM_ROW_INNER_CLASSNAME}>
        <div className="min-w-0 flex-1 space-y-2">
          <Skeleton shape="pill" className="h-4 w-32" />
          <Skeleton shape="pill" className="h-3 w-20" />
        </div>
        <Skeleton className="h-7 w-16" />
      </div>
    </div>
  );
}

export function CloudEnvironmentConnectRows({
  primaryEnvironmentId,
  savedEnvironments,
  showSavedEnvironments = false,
  refreshWhileEmpty = false,
  empty = null,
  selection,
  onDiscoveryReady,
  only,
}: {
  /** Show this machine's row alone, for a view that picks one machine at a time. */
  readonly only?: EnvironmentId;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly savedEnvironments: ReadonlyArray<SavedCloudEnvironmentConnection>;
  readonly showSavedEnvironments?: boolean;
  /** Shows the empty state instead of a skeleton while the first list loads. */
  readonly refreshWhileEmpty?: boolean;
  readonly empty?: ReactNode;
  readonly onDiscoveryReady?: () => void;
  readonly selection?: {
    readonly autoSelectedComputers?: Set<EnvironmentId>;
    readonly selectedIds: ReadonlySet<EnvironmentId>;
    readonly onChange: (environmentId: EnvironmentId, selected: boolean) => void;
  };
}) {
  const gt = useGT();
  const m = useMessages();
  const environmentsState = useRelayEnvironmentDiscovery();
  const retainedEnvironments = useRetainedRelayEnvironments();
  // A single row is a machine the user picked: it stays through a refresh, as it does on the map.
  const discovered = only === undefined ? environmentsState.environments : retainedEnvironments;
  const registerEnvironment = useAtomCommand(environmentCatalog.register, {
    reportFailure: false,
  });
  const refreshRelayEnvironments = useAtomCommand(relayEnvironmentDiscovery.refresh, {
    reportFailure: false,
  });
  const connectRelayEnvironment = (environment: LinkedEnvironment) =>
    registerEnvironment(
      new RelayConnectionRegistration({
        target: new RelayConnectionTarget({
          environmentId: environment.environmentId,
          label: environment.label,
        }),
      }),
    );
  const [connectingEnvironmentIds, setConnectingEnvironmentIds] = useState<
    ReadonlySet<EnvironmentId>
  >(new Set());
  const savedById = new Map(
    savedEnvironments
      .filter((environment) => environment.relayManaged)
      .map((environment) => [environment.environmentId, environment]),
  );
  const savedWithoutRelay = new Set(
    savedEnvironments
      .filter((environment) => !environment.relayManaged)
      .map((environment) => environment.environmentId),
  );
  const desktopLocalIds = new Set(
    savedEnvironments
      .filter((environment) => isDesktopLocalConnectionTarget(environment.entry.target))
      .map((environment) => environment.environmentId),
  );

  // The list is live; this reconnects it right away if it failed.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reconnects a failed live list on mount
  useEffect(() => {
    if (only !== undefined) return;
    void refreshRelayEnvironments();
  }, [refreshRelayEnvironments, only]);
  // A reconnect flips `refreshing` again; the list only loads once.
  const listLoaded = !environmentsState.refreshing;
  const discoveryReadyRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reports the first loaded list to the caller once
  useEffect(() => {
    if (!listLoaded || discoveryReadyRef.current) return;
    discoveryReadyRef.current = true;
    onDiscoveryReady?.();
  }, [listLoaded, onDiscoveryReady]);

  const connectEnvironment = async (environment: LinkedEnvironment) => {
    if (
      discoveredCompatibilityError(
        environmentsState.environments.get(environment.environmentId),
      ) !== null
    )
      return false;
    setConnectingEnvironmentIds((current) => new Set([...current, environment.environmentId]));
    const result = await connectRelayEnvironment(environment);
    setConnectingEnvironmentIds((current) => {
      const next = new Set(current);
      next.delete(environment.environmentId);
      return next;
    });
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: savedWithoutRelay.has(environment.environmentId)
          ? gt`T3 Connect route added`
          : gt`Environment added`,
        description: savedWithoutRelay.has(environment.environmentId)
          ? gt`${{ environment: environment.label }} falls back to T3 Connect when its other routes are unreachable.`
          : gt`Connecting to ${{ environment: environment.label }} through T3 Connect.`,
      });
      return true;
    }
    if (isAtomCommandInterrupted(result)) {
      return false;
    }
    const cause = squashAtomCommandFailure(result);
    const message =
      thrownErrorMessage(cause, m) ?? gt`Could not connect the T3 Connect environment.`;
    const traceId = findErrorTraceId(cause);
    console.error("[t3-connect] Could not connect environment", { message, traceId, cause });
    toastManager.add({
      type: "error",
      title: gt`Could not connect environment`,
      description: message,
      data: traceId
        ? {
            secondaryActionProps: {
              children: gt`Copy trace ID`,
              onClick: () => void navigator.clipboard?.writeText(traceId),
            },
          }
        : undefined,
    });
    return false;
  };

  // Omit machines saved over other routes; onboarding selection must not add a T3 Connect route.
  const isVisibleEnvironment = (environmentId: EnvironmentId) =>
    (only === undefined || environmentId === only) &&
    environmentId !== primaryEnvironmentId &&
    !desktopLocalIds.has(environmentId) &&
    (showSavedEnvironments || !savedById.has(environmentId)) &&
    !(selection && savedWithoutRelay.has(environmentId));
  const visibleEnvironments = [...discovered.values()].filter((environment) =>
    isVisibleEnvironment(environment.environmentId),
  );
  const selectNewComputers = useEffectEvent(
    (environments: typeof environmentsState.environments) => {
      const seen = selection?.autoSelectedComputers;
      if (!selection || !seen) return;
      for (const environment of environments.values()) {
        if (!isVisibleEnvironment(environment.environmentId)) continue;
        const id = environment.environmentId;
        if (
          discoveredCompatibilityError(environment) !== null ||
          savedById.get(id)?.connection.phase === "unsupported"
        ) {
          seen.add(id);
          if (selection.selectedIds.has(id)) selection.onChange(id, false);
          continue;
        }
        if (seen.has(id)) continue;
        seen.add(id);
        selection.onChange(id, true);
        if (!savedById.has(id)) {
          void connectEnvironment(environment).then((connected) => {
            if (!connected) selection.onChange(id, false);
          });
        }
      }
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- auto-selects newly discovered machines from the discovery store and starts their relay connections
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- Discovery results arrive from an external store and auto-selection starts relay connections, which mark themselves connecting.
    selectNewComputers(environmentsState.environments);
  }, [environmentsState.environments]);

  const standalone = showSavedEnvironments || savedEnvironments.length === desktopLocalIds.size;

  if (
    !refreshWhileEmpty &&
    standalone &&
    visibleEnvironments.length === 0 &&
    environmentsState.refreshing &&
    environmentsState.environments.size === 0
  ) {
    return <RemoteEnvironmentRowsSkeleton />;
  }

  if (standalone && visibleEnvironments.length === 0) {
    const discoveryProblem = environmentsState.offline
      ? gt`You appear to be offline.`
      : thrownErrorMessage(Option.getOrNull(environmentsState.error), m);
    if (discoveryProblem !== null && !environmentsState.refreshing) {
      return (
        <div className={ITEM_ROW_CLASSNAME}>
          <p className="text-sm font-medium text-destructive">
            <T>Could not load T3 Connect environments</T>
          </p>
          <p className="mt-1 text-xs text-muted-foreground">{discoveryProblem}</p>
          <Button
            size="sm"
            variant="outline"
            className="mt-3"
            onClick={() => void refreshRelayEnvironments()}
          >
            <T>Try again</T>
          </Button>
        </div>
      );
    }
    return empty;
  }

  return visibleEnvironments.map((environment) => {
    const availability = environment.status?.online ? "online" : "offline";
    const savedEnvironment = savedById.get(environment.environmentId);
    const compatibilityError = discoveredCompatibilityError(environment);
    const unsupported =
      compatibilityError !== null || savedEnvironment?.connection.phase === "unsupported";
    const unsupportedDetail =
      thrownErrorMessage(compatibilityError, m) ??
      (savedEnvironment ? connectionErrorText(savedEnvironment.connection, m) : null);
    const savedConnection = unsupported
      ? presentSavedCloudEnvironmentConnection(
          {
            phase: "unsupported",
            error: unsupportedDetail,
            traceId: null,
          },
          m,
        )
      : savedEnvironment
        ? presentSavedCloudEnvironmentConnection(savedEnvironment.connection, m)
        : null;
    // A connected machine's own config (with the user's icon pick) wins. Before
    // that, the machine's reported status already carries its descriptor, so it
    // can wear its detected glyph before this device ever connects.
    const descriptor = environment.status?.descriptor ?? undefined;
    const machineKind = resolveEnvironmentMachineKind(
      savedEnvironment?.serverConfig ??
        (descriptor === undefined ? null : { environment: descriptor }),
    );
    const dotClassName = savedConnection
      ? savedConnection.tone === "connected"
        ? "bg-success"
        : savedConnection.tone === "connecting"
          ? "bg-warning"
          : savedConnection.tone === "error"
            ? "bg-destructive"
            : "bg-muted-foreground/35"
      : availability === "online"
        ? "bg-success"
        : "bg-muted-foreground/35";
    const notAdded = savedWithoutRelay.has(environment.environmentId)
      ? gt`Saved without T3 Connect`
      : gt`Not added`;
    const statusText =
      unsupported && !savedEnvironment
        ? `T3 Connect · ${notAdded} · ${gt`Client not supported`}`
        : savedConnection
          ? savedConnection.statusText
          : availability === "online"
            ? `T3 Connect · ${notAdded} · ${gt`Online`}`
            : `T3 Connect · ${notAdded} · ${gt`Offline`}`;
    if (selection) {
      return (
        <label
          key={environment.environmentId}
          className="flex cursor-pointer items-center gap-3 rounded-lg border border-border bg-background px-3 py-2.5 has-disabled:cursor-default"
        >
          <Checkbox
            checked={!unsupported && selection.selectedIds.has(environment.environmentId)}
            disabled={unsupported || connectingEnvironmentIds.has(environment.environmentId)}
            onCheckedChange={async (checked) => {
              if (unsupported) return;
              selection.onChange(environment.environmentId, checked);
              if (checked && !savedEnvironment) {
                const connected = await connectEnvironment(environment);
                if (!connected) selection.onChange(environment.environmentId, false);
              }
            }}
          />
          <EnvironmentMachineIcon
            aria-hidden
            kind={machineKind}
            className="size-4 shrink-0 text-muted-foreground"
          />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium">{environment.label}</span>
            {unsupportedDetail !== null ? (
              <span className="mt-0.5 block text-xs text-muted-foreground">
                {unsupportedDetail}
              </span>
            ) : null}
          </span>
          <Tooltip>
            <TooltipTrigger
              render={<span tabIndex={0} />}
              className={cn(
                "max-w-[45%] shrink-0 truncate text-xs",
                savedConnection?.tone === "error" ? "text-destructive" : "text-muted-foreground",
              )}
            >
              {connectingEnvironmentIds.has(environment.environmentId)
                ? gt`Connecting…`
                : (savedConnection?.buttonLabel ??
                  (availability === "online" ? gt`Available` : gt`Offline`))}
            </TooltipTrigger>
            <TooltipPopup>{unsupportedDetail ?? statusText}</TooltipPopup>
          </Tooltip>
        </label>
      );
    }
    return (
      <div key={environment.environmentId} className={ITEM_ROW_CLASSNAME}>
        <div className={ITEM_ROW_INNER_CLASSNAME}>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <ConnectionStatusDot
                dotClassName={dotClassName}
                pingClassName={
                  savedConnection?.tone === "connecting" ? "bg-warning/60 duration-2000" : null
                }
                tooltipText={
                  unsupportedDetail !== null
                    ? unsupportedDetail
                    : savedConnection
                      ? savedConnection.statusText
                      : availability === "online"
                        ? gt`T3 Connect · Online`
                        : gt`T3 Connect · Offline`
                }
              />
              <EnvironmentMachineIcon
                aria-hidden
                kind={machineKind}
                className="size-4 shrink-0 text-muted-foreground"
              />
              <p className="truncate text-sm font-medium">{environment.label}</p>
            </div>
            <p
              className={cn(
                "mt-1 truncate text-xs",
                savedConnection?.tone === "error" ||
                  (savedConnection?.tone === "connecting" &&
                    savedEnvironment?.connection.error &&
                    !savedEnvironment.connection.awaitingApproval)
                  ? "text-destructive"
                  : "text-muted-foreground",
              )}
            >
              {statusText}
            </p>
          </div>
          {unsupported && !savedEnvironment ? (
            <SharedTooltipTrigger
              render={<span className="inline-flex" tabIndex={0} />}
              label={unsupportedDetail ?? gt`Client not supported`}
            >
              <Button size="sm" disabled>
                <T context="verb, adds an environment">Add</T>
              </Button>
            </SharedTooltipTrigger>
          ) : savedConnection ? (
            <Button size="sm" variant="outline" disabled>
              {savedConnection.buttonLabel}
            </Button>
          ) : (
            <Button
              size="sm"
              disabled={connectingEnvironmentIds.size > 0}
              onClick={() => void connectEnvironment(environment)}
            >
              {connectingEnvironmentIds.has(environment.environmentId)
                ? gt`Adding…`
                : savedWithoutRelay.has(environment.environmentId)
                  ? gt`Add route`
                  : gt({ context: "verb, adds an environment" })`Add`}
            </Button>
          )}
        </div>
      </div>
    );
  });
}
