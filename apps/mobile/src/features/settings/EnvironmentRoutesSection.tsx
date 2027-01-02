import { useAtomValue } from "@effect/atom-react";
import {
  type ConnectionRoute,
  connectionRouteId,
  connectionRouteKind,
  connectionRouteLabelText,
  connectionRoutes,
  type EnvironmentPresentation,
  pendingRouteOrder,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import {
  CONNECTION_ROUTE_ICONS,
  connectionRouteStatus,
  isReachedPastTunnel,
} from "@t3tools/client-runtime/environment-page";
import {
  dropIndex,
  gapShift,
  type RowPlace,
  sameRowOrder,
} from "@t3tools/client-runtime/grouped-row-drag";
import { Discovery } from "@t3tools/client-runtime/relay";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Haptics from "expo-haptics";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { StyleSheet, useWindowDimensions, View } from "react-native";

import { HoldDragRow } from "../../components/ui/HoldDragRow";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { environmentCatalog } from "../../connection/catalog";
import { cn } from "../../lib/cn";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";

type Place = RowPlace<{ readonly group: string; readonly id: string }>;

/** The saved routes in the order they are tried. Holding one drags it. */
export function EnvironmentRoutesSection(props: {
  readonly presentation: EnvironmentPresentation;
  readonly active: ConnectionRoute | null;
  readonly failure: SupervisorConnectionState["lastFailure"];
  /** The page stands still while a row is dragged. */
  /** The route being dragged, or null once it was dropped. */
  readonly onDragging: (routeId: string | null) => void;
  readonly onOpen: (routeId: string) => void;
  readonly onAdd: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { presentation, active } = props;
  const { entry, refusedRouteIds } = presentation;
  const { environmentId } = entry.target;
  const reorder = useAtomCommand(environmentCatalog.reorderRoutes, "route reorder");
  const relayStatus = useAtomValue(relayEnvironmentDiscovery.stateValueAtom, (state) =>
    Discovery.relayTunnelStatus(state, environmentId),
  );
  const check = useAtomCommand(relayEnvironmentDiscovery.check, { reportFailure: false });
  const saved = connectionRoutes(entry);
  // Once the account's list is there, which a launch straight into this page gets later.
  const listed = useAtomValue(relayEnvironmentDiscovery.stateValueAtom, (state) =>
    state.environments.has(environmentId),
  );
  const asksAboutTunnel = isReachedPastTunnel(entry, active) && listed;
  const checkTunnel = useEffectEvent((id: EnvironmentId) => void check(id));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a launch does not ask T3 Connect about the tunnels of machines that are connected another way, so the page that shows one does
  useEffect(() => {
    if (asksAboutTunnel) checkTunnel(environmentId);
  }, [asksAboutTunnel, environmentId]);
  const savedIds = saved.map((route) => connectionRouteId(route.target));
  const [pending, setPending] = useState<ReadonlyArray<string> | null>(null);
  const shownPending = pendingRouteOrder(pending, savedIds);
  // Dropped during render so a stale order never outlives the save it was for.
  if (pending !== null && shownPending === null) setPending(null);
  const order = shownPending ?? savedIds;
  const byId = new Map(saved.map((route) => [connectionRouteId(route.target), route]));
  const { fontScale } = useWindowDimensions();
  // Large text puts a route's state under its name.
  const lines = fontScale >= 1.5 ? 46 : 24;
  const rowHeight = Math.max(56, Math.ceil(lines * fontScale) + 32);
  const [drag, setDrag] = useState<{
    readonly place: Place;
    readonly translation: number;
    /** The order it started from, or null once that changed and the drop no longer counts. */
    readonly order: ReadonlyArray<string> | null;
  } | null>(null);
  // A route found by itself can go away while it is held, and its row can't report the end then.
  if (drag !== null && !order.includes(drag.place.row.id)) setDrag(null);
  else if (drag !== null && drag.order !== null && !sameRowOrder(drag.order, order)) {
    setDrag({ ...drag, order: null });
  }
  const to = drag === null ? 0 : dropIndex(drag.place, drag.translation, rowHeight);

  const drop = (place: Place, translation: number, cancelled: boolean) => {
    if (drag?.place.row.id !== place.row.id) return;
    setDrag(null);
    props.onDragging(null);
    const target = dropIndex(place, translation, rowHeight);
    if (cancelled || drag.order === null || target === place.index) return;
    const next = order.filter((id) => id !== place.row.id);
    next.splice(target, 0, place.row.id);
    setPending(next);
    void reorder({ environmentId, routeIds: next }).then((result) => {
      if (result._tag === "Failure") setPending(null);
    });
  };

  return (
    <SettingsSection
      title={gt`Routes`}
      footer={
        order.length > 1 ? gt`Tried from top to bottom. Hold and drag to reorder.` : undefined
      }
    >
      {order.map((id, index) => {
        const route = byId.get(id);
        if (route === undefined) return null;
        const place: Place = { row: { group: "routes", id }, index, count: order.length };
        const lifted = drag?.place.row.id === id;
        const status = connectionRouteStatus(
          route,
          {
            enabled: entry.enabled,
            connected: active !== null,
            active,
            refusedRouteIds,
            failure: props.failure,
            relayStatus,
          },
          m,
        );
        return (
          <HoldDragRow
            key={id}
            enabled={order.length > 1}
            height={rowHeight}
            offset={lifted ? drag.translation : gapShift(place, drag?.place ?? null, to, rowHeight)}
            glides={drag !== null && !lifted}
            raised={lifted}
            onStart={(_view, translation) => {
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
              setDrag({ place, translation, order });
              props.onDragging(id);
            }}
            onMove={(translation) =>
              setDrag((current) => current && { ...current, place, translation })
            }
            onEnd={(translation, cancelled) => drop(place, translation, cancelled)}
          >
            <View className={cn("flex-1 justify-center bg-grouped-card", lifted && "shadow-md")}>
              <ListRow
                icon={CONNECTION_ROUTE_ICONS[connectionRouteKind(route)]}
                label={connectionRouteLabelText(route, m)}
                oneLine
                held={order.length > 1}
                {...(status === null ? {} : { detail: status.text, detailTone: status.tone })}
                onPress={() => props.onOpen(id)}
              />
              {/* Inside the row, whose height the drag counts in. */}
              <View
                className="absolute bottom-0 left-4 right-0 bg-border-subtle"
                style={{ height: StyleSheet.hairlineWidth }}
              />
            </View>
          </HoldDragRow>
        );
      })}
      <ListActionRow icon="plus" label={gt`Add route`} onPress={props.onAdd} />
    </SettingsSection>
  );
}
