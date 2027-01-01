import { useAtom, useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { environmentDraftAtom } from "@t3tools/client-runtime/environment-editing";
import {
  canRemoveRoute,
  ConnectionOnboarding,
  type ConnectionRoute,
  canEditRouteAddress,
  connectionRouteAddress,
  connectionRouteId,
  connectionRouteLabelText,
  connectionRoutes,
  type EnvironmentPresentation,
  isLearned,
  isPairedOverConnect,
  isRelayLearnedRoute,
  routeHttpBaseUrl,
  signsInThroughConnect,
} from "@t3tools/client-runtime/connection";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { rowMoves } from "@t3tools/client-runtime/grouped-row-drag";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Keyboard } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { environmentCatalog } from "../../connection/catalog";
import { pairRouteDirectly } from "../../connection/onboarding";
import { environmentPresentations } from "../../state/presentation";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRemoteConnections } from "../../state/use-remote-environment-registry";
import { useReasonAlert } from "./components/ProblemRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useEnvironmentAccess } from "./environmentActions";

/** One way to reach an environment: its address, where it came from, and its actions. */
export function SettingsConnectionRouteScreen({
  route: { params },
}: StaticScreenProps<{ readonly environmentId: EnvironmentId; readonly routeId: string }>) {
  const { environmentId, routeId } = params;
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const routes = presentation === null ? [] : connectionRoutes(presentation.entry);
  const route = routes.find(({ target }) => connectionRouteId(target) === routeId);
  if (presentation === null || route === undefined) {
    return (
      <SettingsScreen title="">
        <Text className="p-5 text-base text-foreground-muted">
          <T>This route is no longer saved on this device.</T>
        </Text>
      </SettingsScreen>
    );
  }
  return <Route presentation={presentation} routes={routes} route={route} />;
}

function Route(props: {
  readonly presentation: EnvironmentPresentation;
  readonly routes: ReadonlyArray<ConnectionRoute>;
  readonly route: ConnectionRoute;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const showReason = useReasonAlert();
  const { onUpdateEnvironment } = useRemoteConnections();
  const reorder = useAtomCommand(environmentCatalog.reorderRoutes, "route reorder");
  const removeRoute = useAtomCommand(environmentCatalog.removeRoute, { reportFailure: false });
  const pairDirectly = useAtomCommand(pairRouteDirectly, { reportFailure: false });
  const { presentation, routes, route } = props;
  const { environmentId } = presentation.entry.target;
  const routeId = connectionRouteId(route.target);
  const label = connectionRouteLabelText(route, m);
  const address = connectionRouteAddress(route);
  const access = useEnvironmentAccess(environmentId, presentation);
  // Only the address someone typed can change; T3 Connect keeps the others current.
  const editable = canEditRouteAddress(presentation.entry, routeId);
  const saved = routeHttpBaseUrl(route) ?? "";
  const [draft, setDraft] = useAtom(environmentDraftAtom(environmentId, `address:${routeId}`));
  const [busy, setBusy] = useState<"save" | "pair" | null>(null);
  const changed = editable && draft !== null && draft.trim() !== "" && draft.trim() !== saved;

  const leave = () => {
    if (navigation.isFocused()) navigation.goBack();
  };
  const report = (title: string, result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    showReason(
      title,
      errorDisplayMessage(squashAtomCommandFailure(result), m) ??
        gt`The action could not be completed. Try again.`,
    );
  };
  const save = async () => {
    if (!changed || busy !== null) return;
    Keyboard.dismiss();
    setBusy("save");
    const result = await onUpdateEnvironment(environmentId, { displayUrl: draft.trim() });
    setBusy(null);
    if (result._tag === "Success") {
      // An address typed while this one was saved is kept.
      setDraft((current) => (current === draft ? null : current));
      leave();
    } else report(gt`Address not saved`, result);
  };
  // A code is minted over the live session, on a host that can bind it to this device.
  const canPair =
    isRelayLearnedRoute(route) &&
    access.route !== null &&
    signsInThroughConnect(access.route) &&
    Option.isSome(access.prepared) &&
    ConnectionOnboarding.supportsDirectPairing(access.prepared.value.descriptor);
  const pair = async () => {
    setBusy("pair");
    const result = await pairDirectly({ environmentId, routeId });
    setBusy(null);
    // The route is saved anew under its own sign-in, so this page's one is gone.
    if (result._tag === "Success") leave();
    else report(gt`Could not pair directly`, result);
  };
  const confirmRemove = () =>
    void Dialog.confirm({
      title: gt`Remove ${{ route: label }}?`,
      ...(address === null ? {} : { message: address }),
      confirmText: gt`Remove`,
      destructive: true,
      onConfirm: () =>
        void removeRoute({ environmentId, routeId }).then((result) => {
          if (result._tag === "Success") leave();
          else report(gt`Could not remove the route`, result);
        }),
    });

  // The order without dragging, for screen readers.
  const ids = routes.map(({ target }) => connectionRouteId(target));
  const moves = rowMoves({ index: ids.indexOf(routeId), count: ids.length }).map(
    ({ id, title, to }) => ({
      id,
      title: m(title),
      icon: id === "up" || id === "top" ? "arrow.up" : "arrow.down",
      onPress: () => {
        const next = ids.filter((other) => other !== routeId);
        next.splice(to, 0, routeId);
        void reorder({ environmentId, routeIds: next });
      },
    }),
  );

  return (
    <SettingsScreen
      title={label}
      {...(changed
        ? {
            confirm: { label: gt`Save`, loading: busy === "save", onPress: () => void save() },
          }
        : moves.length === 0
          ? {}
          : { menus: [{ title: gt`Route order`, icon: "ellipsis" as const, items: moves }] })}
    >
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection
          separated
          footer={
            isPairedOverConnect(route)
              ? gt`Removed when you sign out of CabriCode Cloud or switch accounts.`
              : undefined
          }
        >
          {editable ? (
            <ListInputRow
              label={gt`Address`}
              keyboard="url"
              placeholder="192.168.1.100:8080"
              value={draft ?? saved}
              disabled={busy !== null}
              returnKeyType="done"
              onChangeText={setDraft}
              onSubmit={() => void save()}
            />
          ) : address === null ? null : (
            <ListRowLayout label={gt`Address`} detail={address} oneLine />
          )}
          <ListRowLayout
            label={gt({ context: "how a route was added" })`Added`}
            oneLine
            detail={
              route.target._tag === "RelayConnectionTarget"
                ? gt`By ${{ product: "CabriCode Cloud" }}`
                : isLearned(route)
                  ? gt({ context: "how a route was added" })`Automatically`
                  : isPairedOverConnect(route)
                    ? gt`Paired directly`
                    : gt({ context: "how a route was added" })`By pairing`
            }
          />
        </SettingsSection>
        {canPair ? (
          <SettingsSection
            footer={gt`Pair directly to keep working on this route when CabriCode Cloud is down.`}
          >
            <ListActionRow
              icon="link"
              label={gt`Pair directly`}
              loading={busy === "pair"}
              disabled={busy !== null}
              onPress={() => void pair()}
            />
          </SettingsSection>
        ) : null}
        {canRemoveRoute(routes, route) ? (
          <SettingsSection>
            <ListActionRow
              icon="trash"
              tone="danger"
              label={gt`Remove route`}
              disabled={busy !== null}
              onPress={confirmRemove}
            />
          </SettingsSection>
        ) : null}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
