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
import { GripVerticalIcon, XIcon } from "lucide-react";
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
import { SettingsStatusDot } from "./SettingsStatusDot";

export function EnvironmentRoutesList({
  environment,
}: {
  readonly environment: EnvironmentPresentation;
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
    <div>
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        modifiers={[restrictToVerticalAxis, restrictToParentElement]}
        onDragEnd={handleDragEnd}
      >
        <SortableContext items={order} strategy={verticalListSortingStrategy}>
          <ol
            aria-label={gt`Routes to ${{ environment: environment.label }}, preferred first`}
            className="*:not-first:border-t *:not-first:border-border/50"
          >
            {routes.map((route, index) => (
              <SortableRouteRow
                key={connectionRouteId(route.target)}
                route={route}
                position={index + 1}
                inUse={connectionRouteId(route.target) === activeRouteId}
                refused={environment.refusedRouteIds.includes(connectionRouteId(route.target))}
                sortable={routes.length > 1}
                removable={canRemoveRoute(routes, route)}
                onRemove={() => void confirmRemove(route)}
                pairingRouteId={pairingRouteId}
                onPairDirectly={
                  canMintDirectPairing && isRelayLearnedRoute(route)
                    ? () => void pairRouteAndReport(connectionRouteId(route.target))
                    : null
                }
              />
            ))}
          </ol>
        </SortableContext>
      </DndContext>
    </div>
  );
}

function SortableRouteRow({
  route,
  position,
  inUse,
  refused,
  sortable,
  removable,
  onRemove,
  pairingRouteId,
  onPairDirectly,
}: {
  readonly route: ConnectionRoute;
  readonly position: number;
  readonly inUse: boolean;
  readonly refused: boolean;
  readonly sortable: boolean;
  readonly removable: boolean;
  readonly onRemove: () => void;
  readonly pairingRouteId: string | null;
  readonly onPairDirectly: (() => void) | null;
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
        "flex min-h-14 items-center gap-2 py-2.5",
        isDragging && "relative z-10 rounded-md bg-background shadow-md",
      )}
    >
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-2 text-sm font-medium text-foreground">
          {label}
          {inUse ? (
            <span className="inline-flex items-center gap-1.5 text-xs font-normal text-muted-foreground">
              <SettingsStatusDot tone="success" />
              <T>In use</T>
            </span>
          ) : null}
          {refused ? (
            <span className="inline-flex items-center gap-1.5 text-xs font-normal text-destructive">
              <SettingsStatusDot tone="danger" />
              <T>Sign-in refused</T>
            </span>
          ) : null}
        </p>
        {address !== null ? (
          <p className="mt-0.5 truncate text-xs text-muted-foreground">
            {address}
            {isLearned(route) ? `, ${gt`found automatically`}` : ""}
            {isPairedOverConnect(route) ? (
              <>
                {", "}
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
          <p className="mt-0.5 text-xs text-muted-foreground">
            <T>The host refused this device's sign-in. Pair this address again with Add route.</T>
          </p>
        ) : null}
      </div>
      {onPairDirectly !== null ? (
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              size="sm"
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
      ) : null}
      {sortable ? (
        <button
          type="button"
          ref={setActivatorNodeRef}
          {...attributes}
          {...listeners}
          aria-label={gt`Reorder ${{ route: label }}, position ${{ position }}`}
          className="flex size-7 shrink-0 cursor-grab touch-none items-center justify-center rounded-md text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing"
        >
          <GripVerticalIcon className="size-3.5" />
        </button>
      ) : null}
      {removable ? (
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost-muted"
              size="icon-sm"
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
          <XIcon />
        </SharedTooltipTrigger>
      ) : null}
    </li>
  );
}
