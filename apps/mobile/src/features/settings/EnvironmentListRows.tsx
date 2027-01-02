import { useAtomValue } from "@effect/atom-react";
import { availableCloudEnvironmentPresentation } from "@t3tools/client-runtime/cloud-environment-presentation";
import {
  type EnvironmentConnectionPhase,
  hostFreezeNotice,
} from "@t3tools/client-runtime/connection";
import {
  ENVIRONMENT_ACTIONS,
  type EnvironmentAction,
  environmentListLine,
  environmentRowActions,
  type EnvironmentStatusLine,
  environmentSwipeActions,
} from "@t3tools/client-runtime/environment-page";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { useWindowDimensions, View } from "react-native";
import { useResolveClassNames } from "uniwind";
import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { Menu } from "../../components/ui/Menu";
import { RowPressable } from "../../components/ui/RowPressable";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { environmentPresentations } from "../../state/presentation";
import type { ConnectedEnvironmentSummary } from "../../state/remote-runtime-types";
import { serverEnvironment } from "../../state/server";
import { ConnectionStatusDot } from "../connection/ConnectionStatusDot";
import type { RelayEnvironmentView } from "../connection/useConnectionController";
import { ThreadSwipeable } from "../home/thread-swipe-actions";
import { useEnvironmentAccess, useEnvironmentActions } from "./environmentActions";

/** A machine's icon on a tile, with its connection as a dot on the corner. */
function MachineTile(props: {
  readonly kind: EnvironmentMachineKind;
  readonly phase: EnvironmentConnectionPhase | null;
}) {
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="size-[40px]"
    >
      <View className="size-[38px] items-center justify-center rounded-[10px] border-continuous bg-icon-tile">
        <EnvironmentMachineSymbol
          kind={props.kind}
          size={20}
          tintColorClassName="accent-foreground"
        />
      </View>
      {props.phase === null ? null : (
        // The ring is the card showing around the dot.
        <View className="absolute bottom-0 right-0 size-[15px] items-center justify-center rounded-full bg-grouped-card">
          <ConnectionStatusDot state={props.phase} pulse={false} size={10} />
        </View>
      )}
    </View>
  );
}

/** Keeps one row's swipe tray open at a time. */
export function useOpenSwipe() {
  const open = useRef<SwipeableMethods | null>(null);
  return {
    close: () => open.current?.close(),
    handlers: {
      onSwipeableWillOpen: (methods: SwipeableMethods) => {
        if (open.current !== methods) open.current?.close();
        open.current = methods;
      },
      onSwipeableClose: (methods: SwipeableMethods) => {
        if (open.current === methods) open.current = null;
      },
    },
  };
}

/** One saved machine: a tap opens its page, and a swipe or a hold acts on it. */
export function EnvironmentListRow(props: {
  readonly environment: ConnectedEnvironmentSummary;
  readonly swipe: ReturnType<typeof useOpenSwipe>["handlers"];
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const cardColor = useResolveClassNames("bg-grouped-card").backgroundColor;
  const { width } = useWindowDimensions();
  const runAction = useEnvironmentActions();
  const { environment, onOpen } = props;
  const { environmentId, environmentLabel: label, connectionState: phase } = environment;
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const access = useEnvironmentAccess(environmentId, presentation);
  const off = !environment.isEnabled && phase !== "unsupported";
  // The last freeze stays known after a machine drops; the drop is what matters then.
  const freeze = access.connected
    ? hostFreezeNotice(label, serverConfig?.lastEventLoopStall, m)
    : null;
  const line: EnvironmentStatusLine =
    presentation?.entry.serverUpdateRequired === true && !off
      ? { text: gt`Update required`, tone: "warning" }
      : freeze !== null
        ? { text: freeze.title, tone: "warning" }
        : environmentListLine(
            {
              entry: { enabled: environment.isEnabled },
              connection: {
                phase,
                error: environment.connectionError,
                awaitingApproval: presentation?.connection.awaitingApproval,
                expectedOffline: presentation?.connection.expectedOffline,
              },
            },
            access.route,
            m,
          );
  const run = (action: EnvironmentAction) => runAction(action, environmentId, { onRename: onOpen });
  const swipeAction = (action: EnvironmentAction) => {
    const title =
      action === "remove"
        ? gt({ context: "verb, swipe action" })`Remove`
        : m(ENVIRONMENT_ACTIONS[action].title);
    return {
      accessibilityLabel: `${title}, ${label}`,
      icon: ENVIRONMENT_ACTIONS[action].icon,
      label: title,
      destructive: action === "remove",
      onPress: () => run(action),
    };
  };
  const [primary, ...rest] = environmentSwipeActions(access.actions).map(swipeAction);
  const [secondary, last] = rest;
  if (primary === undefined) return null;
  return (
    <ThreadSwipeable
      resetKey={environmentId}
      threadKey={`environment:${environmentId}`}
      threadTitle={label}
      backgroundColor={cardColor ?? "transparent"}
      fullSwipeWidth={width - 40}
      // Only switching it off or on is quickly undone.
      fullSwipeAction={access.actions.canSwitch ? "primary" : "none"}
      onDelete={() => run("remove")}
      {...props.swipe}
      primaryAction={primary}
      secondaryAction={secondary ?? null}
      {...(last === undefined ? {} : { lastAction: last })}
    >
      {(_close, accessibility) => (
        <Menu
          shouldOpenOnLongPress
          actions={environmentRowActions({
            ...access.actions,
            canRename: access.canRename,
          }).map((action) => ({
            id: action,
            title: m(ENVIRONMENT_ACTIONS[action].title),
            image: ENVIRONMENT_ACTIONS[action].icon,
            ...(action === "remove" ? { attributes: { destructive: true } } : {}),
          }))}
          onPressAction={({ nativeEvent }) => run(nativeEvent.event as EnvironmentAction)}
        >
          <ListRow
            {...accessibility}
            tile={
              <MachineTile
                kind={resolveEnvironmentMachineKind(serverConfig)}
                phase={
                  off
                    ? null
                    : presentation?.connection.expectedOffline === true
                      ? "available"
                      : phase
                }
              />
            }
            label={label}
            description={line.text}
            descriptionTone={line.tone}
            oneLine
            dimmed={off}
            onPress={onOpen}
          />
        </Menu>
      )}
    </ThreadSwipeable>
  );
}

/** A machine of the account that isn't on this device yet. */
export function AvailableEnvironmentRow(props: {
  readonly entry: RelayEnvironmentView;
  readonly onAdd: () => Promise<unknown>;
}) {
  const gt = useGT();
  const m = useMessages();
  const { entry } = props;
  // Until the environment moves to the ones on this device, or fails.
  const [adding, setAdding] = useState(false);
  const { label } = entry.environment;
  const { status } = entry;
  const presented = availableCloudEnvironmentPresentation(
    {
      isStatusPending: entry.availability === "checking",
      status,
      statusError: entry.error,
      statusErrorTraceId: entry.traceId,
    },
    m,
  );
  const { connectionError: error, connectionErrorTraceId: traceId } = presented;
  const unsupported = presented.connectionState === "unsupported";
  const row = (
    <ListRowLayout
      tile={
        <MachineTile
          kind={resolveEnvironmentMachineKind(
            status?.descriptor === undefined ? null : { environment: status.descriptor },
          )}
          phase={null}
        />
      }
      label={label}
      description={presented.summary}
      descriptionTone={error === null || unsupported ? "muted" : "danger"}
      oneLine
      accessory={
        unsupported ? undefined : (
          <Button
            label={gt({ context: "verb" })`Add`}
            accessibilityLabel={gt`Add ${{ environment: label }}`}
            tone="text"
            size="compact"
            loading={adding}
            onPress={() => {
              setAdding(true);
              void props.onAdd().finally(() => setAdding(false));
            }}
          />
        )
      }
    />
  );
  if (error === null) return row;
  return (
    <RowPressable
      accessibilityRole="button"
      accessibilityLabel={`${label}, ${presented.summary}`}
      className="bg-grouped-card"
      onPress={() =>
        Dialog.alert(label, error, [
          { text: gt`Close`, style: "cancel" },
          ...(traceId === null
            ? []
            : [
                {
                  text: gt`Copy trace ID`,
                  onPress: () => copyTextWithHaptic(traceId, { target: "connection-trace-id" }),
                },
              ]),
        ])
      }
    >
      {row}
    </RowPressable>
  );
}
