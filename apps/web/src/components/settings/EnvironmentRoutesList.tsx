import {
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  canRemoveRoute,
  ConnectionOnboarding,
  type ConnectionRoute,
  connectionRouteAddress,
  connectionRouteId,
  connectionRouteLabelText,
  connectionRoutes,
  isLearned,
  isPairedOverConnect,
  isRelayLearnedRoute,
  pendingRouteOrder,
  signsInThroughConnect,
} from "@t3tools/client-runtime/connection";
import { GripVerticalIcon, PlusIcon, XIcon } from "lucide-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { environmentCatalog } from "~/connection/catalog";
import { pairRouteDirectly } from "~/connection/onboarding";
import { cn } from "~/lib/utils";
import type { EnvironmentPresentation } from "~/state/environments";
import { usePreparedConnection } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";

export function EnvironmentRoutesList({
  environment,
  connectNotLinked = false,
  onAddRoute,
}: {
  readonly environment: EnvironmentPresentation;
  /** True when the last connection failed because this host is not linked to T3 Connect. */
  readonly connectNotLinked?: boolean;
  readonly onAddRoute: (address?: string | null) => void;
}) {
  const saved = connectionRoutes(environment.entry);
  const savedIds = saved.map((route) => connectionRouteId(route.target));
  const [pending, setPending] = useState<ReadonlyArray<string> | null>(null);
  const shownPending = pendingRouteOrder(pending, savedIds);
  // Dropped during render so a stale order never outlives the save it was for.
  if (pending !== null && shownPending === null) setPending(null);
  const order: Array<string> = shownPending === null ? savedIds : [...shownPending];
  const byId = new Map(saved.map((route) => [connectionRouteId(route.target), route]));
  const routes = order.flatMap((id) => byId.get(id) ?? []);

  const gt = useGT();
  const messages = useMessages();
  const prepared = usePreparedConnection(environment.environmentId);
  const activeRouteId =
    prepared._tag === "Some" && environment.connection.phase === "connected"
      ? connectionRouteId(prepared.value.target)
      : null;
  const reorder = useAtomCommand(environmentCatalog.reorderRoutes, "Reorder routes");
  const removeRoute = useAtomCommand(environmentCatalog.removeRoute, "Remove route");
  const pairDirectly = useAtomCommand(pairRouteDirectly, "Pair directly");
  const [pairingRouteId, setPairingRouteId] = useState<string | null>(null);
  // A code is minted over the live session, on a host that can bind it to this device.
  const canMintDirectPairing =
    signsInThroughConnect(
      routes.find((route) => connectionRouteId(route.target) === activeRouteId),
    ) &&
    prepared._tag === "Some" &&
    ConnectionOnboarding.supportsDirectPairing(prepared.value.descriptor);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const pairRouteAndReport = async (routeId: string) => {
    setPairingRouteId(routeId);
    const result = await pairDirectly({ environmentId: environment.environmentId, routeId });
    setPairingRouteId(null);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not pair directly`,
        description: errorDisplayMessage(failure, messages) ?? undefined,
      }),
    );
  };

  const confirmRemove = async (route: ConnectionRoute) => {
    const address = connectionRouteAddress(route);
    const confirmed = await requestConfirmDialog(
      address === null
        ? gt`Remove ${{ route: connectionRouteLabelText(route, messages) }} route?`
        : gt`Remove ${{ route: connectionRouteLabelText(route, messages) }} route?
${{ address }}`,
      { variant: "destructive" },
    );
    if (confirmed !== true) return;
    await removeRoute({
      environmentId: environment.environmentId,
      routeId: connectionRouteId(route.target),
    });
  };

  const handleDragEnd = (event: DragEndEvent) => {
    if (event.over === null || event.active.id === event.over.id) return;
    const next = arrayMove(
      order,
      order.indexOf(String(event.active.id)),
      order.indexOf(String(event.over.id)),
    );
    setPending(next);
    void reorder({ environmentId: environment.environmentId, routeIds: next }).then((result) => {
      if (result._tag === "Failure") setPending(null);
    });
  };

  return (
    <div className="mt-2 border-t border-border/50 py-2">
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        modifiers={[restrictToVerticalAxis, restrictToParentElement]}
        onDragEnd={handleDragEnd}
      >
        <SortableContext items={order} strategy={verticalListSortingStrategy}>
          <ol aria-label={gt`Routes to ${{ environment: environment.label }}, preferred first`}>
            {routes.map((route, index) => {
              const id = connectionRouteId(route.target);
              const address = connectionRouteAddress(route);
              const relayLearned = isRelayLearnedRoute(route);
              return (
                <SortableRouteRow
                  key={id}
                  route={route}
                  position={index + 1}
                  inUse={id === activeRouteId}
                  refused={environment.refusedRouteIds.includes(id)}
                  removable={canRemoveRoute(routes, route)}
                  onRemove={() => void confirmRemove(route)}
                  pairingRouteId={pairingRouteId}
                  onPairDirectly={
                    canMintDirectPairing && relayLearned ? () => void pairRouteAndReport(id) : null
                  }
                  onPairWithCode={
                    !canMintDirectPairing && connectNotLinked && relayLearned && address !== null
                      ? () => onAddRoute(address)
                      : null
                  }
                />
              );
            })}
          </ol>
        </SortableContext>
      </DndContext>
      <div className="-ml-1.5 pt-1">
        <Button size="xs" variant="ghost-muted" onClick={() => onAddRoute()}>
          <PlusIcon className="size-3" />
          <T>Add route</T>
        </Button>
      </div>
    </div>
  );
}

function SortableRouteRow({
  route,
  position,
  inUse,
  refused,
  removable,
  onRemove,
  pairingRouteId,
  onPairDirectly,
  onPairWithCode,
}: {
  readonly route: ConnectionRoute;
  readonly position: number;
  readonly inUse: boolean;
  readonly refused: boolean;
  readonly removable: boolean;
  readonly onRemove: () => void;
  readonly pairingRouteId: string | null;
  readonly onPairDirectly: (() => void) | null;
  readonly onPairWithCode: (() => void) | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const id = connectionRouteId(route.target);
  const label = connectionRouteLabelText(route, messages);
  const address = connectionRouteAddress(route);
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id });

  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(
        "flex items-center gap-2 py-2",
        isDragging && "relative z-10 rounded-md bg-background shadow-md",
      )}
    >
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-1.5 text-xs font-medium text-foreground">
          {label}
          {inUse ? (
            <span className="rounded-sm bg-success/12 px-1 text-2xs font-normal text-success-foreground">
              <T>In use</T>
            </span>
          ) : null}
          {refused ? (
            <span className="rounded-sm bg-destructive/8 px-1 text-2xs font-normal text-destructive-foreground">
              <T>Sign-in refused</T>
            </span>
          ) : null}
        </p>
        {address !== null ? (
          <p className="truncate text-2xs text-muted-foreground">
            {address}
            {isRelayLearnedRoute(route)
              ? ` · ${gt`found automatically · signs in via T3 Connect`}`
              : isLearned(route)
                ? ` · ${gt`found automatically`}`
                : ""}
            {isPairedOverConnect(route) ? (
              <>
                {" · "}
                <SharedTooltipTrigger
                  render={<span />}
                  label={<T>Removed when you sign out of T3 Connect or switch accounts.</T>}
                >
                  {gt`paired directly`}
                </SharedTooltipTrigger>
              </>
            ) : null}
          </p>
        ) : null}
        {refused && address !== null ? (
          <p className="text-2xs text-muted-foreground">
            <T>The host refused this device's sign-in. Pair this address again with Add route.</T>
          </p>
        ) : null}
      </div>
      {onPairDirectly !== null ? (
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              disabled={pairingRouteId !== null}
              aria-busy={pairingRouteId === id}
              onClick={onPairDirectly}
            />
          }
          label={
            <T>
              Pair this address so it keeps working without T3 Connect. The host lists this device
              under Sharing & access.
            </T>
          }
        >
          {pairingRouteId === id ? <T>Pairing…</T> : <T>Pair directly</T>}
        </SharedTooltipTrigger>
      ) : onPairWithCode !== null ? (
        <SharedTooltipTrigger
          render={<Button type="button" size="xs" variant="ghost-muted" onClick={onPairWithCode} />}
          label={
            <T>
              Pair this address with a pairing code from the host so it works without T3 Connect.
            </T>
          }
        >
          <T>Pair with code</T>
        </SharedTooltipTrigger>
      ) : null}
      <button
        type="button"
        ref={setActivatorNodeRef}
        {...attributes}
        {...listeners}
        aria-label={gt`Reorder ${{ route: label }}, position ${{ position }}`}
        className="flex size-6 shrink-0 cursor-grab touch-none items-center justify-center rounded text-muted-foreground/70 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing"
      >
        <GripVerticalIcon className="size-3.5" />
      </button>
      {removable ? (
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`Remove ${{ route: label }} route`}
              onClick={onRemove}
            />
          }
          label={
            <>
              <T>Remove route</T>
            </>
          }
        >
          <XIcon className="size-3" />
        </SharedTooltipTrigger>
      ) : null}
    </li>
  );
}
