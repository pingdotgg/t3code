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
  type ConnectionRoute,
  connectionRouteAddress,
  connectionRouteId,
  connectionRouteLabelText,
  connectionRoutes,
  isLearned,
  pendingRouteOrder,
} from "@t3tools/client-runtime/connection";
import { GripVerticalIcon, PencilIcon, PlusIcon, XIcon } from "lucide-react";
import * as Option from "effect/Option";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { environmentCatalog } from "~/connection/catalog";
import { cn } from "~/lib/utils";
import type { EnvironmentPresentation } from "~/state/environments";
import { usePreparedConnection } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { EditSshRouteDialog, type EditableSshRoute } from "./EditSshRouteDialog";

export function EnvironmentRoutesList({
  environment,
  onAddRoute,
}: {
  readonly environment: EnvironmentPresentation;
  readonly onAddRoute: () => void;
}) {
  const saved = connectionRoutes(environment.entry);
  const savedIds = saved.map((route) => connectionRouteId(route.target));
  const [pending, setPending] = useState<ReadonlyArray<string> | null>(null);
  const [editingSshRoute, setEditingSshRoute] = useState<EditableSshRoute | null>(null);
  const canEditSsh = window.desktopBridge !== undefined;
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
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const confirmRemove = async (route: ConnectionRoute) => {
    const address = connectionRouteAddress(route);
    const confirmed = await requestConfirmDialog(
      address === null
        ? gt("Remove {route} route?", { route: connectionRouteLabelText(route, messages) })
        : gt("Remove {route} route?\n{address}", {
            route: connectionRouteLabelText(route, messages),
            address,
          }),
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
          <ol
            aria-label={gt("Routes to {environment}, preferred first", {
              environment: environment.label,
            })}
          >
            {routes.map((route, index) => {
              const profile = Option.getOrNull(route.profile);
              const editableSshRoute =
                canEditSsh &&
                route.target._tag === "SshConnectionTarget" &&
                profile?._tag === "SshConnectionProfile"
                  ? {
                      environmentId: environment.environmentId,
                      environmentLabel: environment.label,
                      connectionId: route.target.connectionId,
                      target: profile.target,
                    }
                  : null;
              return (
                <SortableRouteRow
                  key={connectionRouteId(route.target)}
                  route={route}
                  position={index + 1}
                  inUse={connectionRouteId(route.target) === activeRouteId}
                  refused={environment.refusedRouteIds.includes(connectionRouteId(route.target))}
                  removable={canRemoveRoute(routes, route)}
                  {...(editableSshRoute
                    ? { onEdit: () => setEditingSshRoute(editableSshRoute) }
                    : {})}
                  onRemove={() => void confirmRemove(route)}
                />
              );
            })}
          </ol>
        </SortableContext>
      </DndContext>
      <div className="-ml-1.5 pt-1">
        <Button size="xs" variant="ghost-muted" onClick={onAddRoute}>
          <PlusIcon className="size-3" />
          <T>Add route</T>
        </Button>
      </div>
      <EditSshRouteDialog route={editingSshRoute} onClose={() => setEditingSshRoute(null)} />
    </div>
  );
}

function SortableRouteRow({
  route,
  position,
  inUse,
  refused,
  removable,
  onEdit,
  onRemove,
}: {
  readonly route: ConnectionRoute;
  readonly position: number;
  readonly inUse: boolean;
  readonly refused: boolean;
  readonly removable: boolean;
  readonly onEdit?: () => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const id = connectionRouteId(route.target);
  const label = connectionRouteLabelText(route, messages);
  const address = connectionRouteAddress(route);
  const sshProfile = Option.getOrNull(route.profile);
  const sshTarget = sshProfile?._tag === "SshConnectionProfile" ? sshProfile.target : null;
  const sshAuthSummary = [sshTarget?.identityFile, sshTarget?.certificateFile]
    .filter((value): value is string => Boolean(value?.trim()))
    .join(" · ");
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
            {sshAuthSummary ? ` · ${sshAuthSummary}` : ""}
            {isLearned(route) ? ` · ${gt("found automatically")}` : ""}
          </p>
        ) : null}
        {refused && address !== null ? (
          <p className="text-2xs text-muted-foreground">
            <T>The host refused this device's sign-in. Pair this address again with Add route.</T>
          </p>
        ) : null}
      </div>
      {onEdit ? (
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt("Edit {route} route", { route: label })}
              onClick={onEdit}
            />
          }
          label={
            <>
              <T>Edit route</T>
            </>
          }
        >
          <PencilIcon className="size-3" />
        </SharedTooltipTrigger>
      ) : null}
      <button
        type="button"
        ref={setActivatorNodeRef}
        {...attributes}
        {...listeners}
        aria-label={gt("Reorder {route}, position {position}", { route: label, position })}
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
              aria-label={gt("Remove {route} route", { route: label })}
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
