import {
  DndContext,
  type DragEndEvent,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  arrayMove,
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
import { type KeyboardEvent, useState } from "react";
import { flushSync } from "react-dom";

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
  onAddRoute,
}: {
  readonly environment: EnvironmentPresentation;
  readonly onAddRoute: () => void;
}) {
  const saved = connectionRoutes(environment.entry);
  const savedIds = saved.map((route) => connectionRouteId(route.target));
  const [pending, setPending] = useState<{
    readonly order: ReadonlyArray<string>;
    readonly saving: boolean;
  } | null>(null);
  const shownPending = pendingRouteOrder(pending?.order ?? null, savedIds);
  // Dropped during render so a stale order never outlives the save it was for. Until that save is
  // answered, a match can still be undone by an earlier move that is also being saved.
  if (pending !== null && !pending.saving && shownPending === null) setPending(null);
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
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  const [announcement, setAnnouncement] = useState("");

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

  const moveRoute = (from: number, to: number) => {
    const next = arrayMove(order, from, to);
    setPending({ order: next, saving: true });
    void reorder({ environmentId: environment.environmentId, routeIds: next }).then((result) => {
      setPending((current) => {
        if (current?.order !== next) return current;
        return result._tag === "Failure" ? null : { order: next, saving: false };
      });
    });
  };

  const handleDragEnd = (event: DragEndEvent) => {
    if (event.over === null || event.active.id === event.over.id) return;
    moveRoute(order.indexOf(String(event.active.id)), order.indexOf(String(event.over.id)));
  };

  // The settings dialog keeps arrow keys from reaching a keyboard drag, so arrows move the route
  // directly, as in the sidebar row editor.
  const moveWithKey = (route: ConnectionRoute, event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    const from = routes.indexOf(route);
    const to = from + (event.key === "ArrowUp" ? -1 : 1);
    if (to < 0 || to >= routes.length) return;
    const grip = event.currentTarget;
    flushSync(() => {
      moveRoute(from, to);
      setAnnouncement(
        gt`${{ item: connectionRouteLabelText(route, messages) }} moved to position ${{ position: to + 1 }} of ${{ count: routes.length }}.`,
      );
    });
    // Moving the row in the list drops focus.
    grip.focus();
  };

  const routeName = (id: string | number) => {
    const route = byId.get(String(id));
    return route ? connectionRouteLabelText(route, messages) : "";
  };

  return (
    <div className="mt-2 border-t border-border/50 py-2">
      <div aria-live="polite" className="sr-only">
        {announcement}
      </div>
      <DndContext
        sensors={sensors}
        accessibility={{
          screenReaderInstructions: {
            draggable: gt`Use the up and down arrow keys to move this route.`,
          },
          announcements: {
            onDragStart: ({ active }) => gt`Picked up ${{ item: routeName(active.id) }}.`,
            onDragOver: () => undefined,
            onDragEnd: ({ active, over }) =>
              over === null || over.id === active.id
                ? gt`Put ${{ item: routeName(active.id) }} back.`
                : gt`Dropped ${{ item: routeName(active.id) }}.`,
            onDragCancel: ({ active }) => gt`Put ${{ item: routeName(active.id) }} back.`,
          },
        }}
        collisionDetection={closestCenter}
        modifiers={[restrictToVerticalAxis, restrictToParentElement]}
        onDragEnd={handleDragEnd}
      >
        <SortableContext items={order} strategy={verticalListSortingStrategy}>
          <ol aria-label={gt`Routes to ${{ environment: environment.label }}, preferred first`}>
            {routes.map((route, index) => (
              <SortableRouteRow
                key={connectionRouteId(route.target)}
                route={route}
                position={index + 1}
                inUse={connectionRouteId(route.target) === activeRouteId}
                refused={environment.refusedRouteIds.includes(connectionRouteId(route.target))}
                removable={canRemoveRoute(routes, route)}
                onMoveKeyDown={(event) => moveWithKey(route, event)}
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
      <div className="-ml-1.5 pt-1">
        <Button size="xs" variant="ghost-muted" onClick={onAddRoute}>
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
  onMoveKeyDown,
  onRemove,
  pairingRouteId,
  onPairDirectly,
}: {
  readonly route: ConnectionRoute;
  readonly position: number;
  readonly inUse: boolean;
  readonly refused: boolean;
  readonly removable: boolean;
  readonly onMoveKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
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
            {isLearned(route) ? ` · ${gt`found automatically`}` : ""}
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
      ) : null}
      <button
        type="button"
        ref={setActivatorNodeRef}
        {...attributes}
        {...listeners}
        onKeyDown={onMoveKeyDown}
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
