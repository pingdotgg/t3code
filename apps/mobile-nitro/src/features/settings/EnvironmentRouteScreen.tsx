import { useAtom, useAtomValue } from "@effect/atom-react";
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
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import {
  environmentCatalog,
  environmentPresentations,
  pairRouteDirectly,
  updateBearerConnection,
} from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirm, dismissKeyboard } from "../../ui/uikit.ts";
import { FieldRow, Note, SettingsPage } from "./controls.tsx";
import { useEnvironmentAccess } from "./environmentActions.ts";
import { showReason } from "./ProblemRow.tsx";

/** One way to reach an environment: its address, where it came from, and its actions. */
export function EnvironmentRouteScreen() {
  const m = useMessages();
  const { environmentId, routeId } = useRoute().params as SettingsRoutes["EnvironmentRoute"];
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const routes = presentation === null ? [] : connectionRoutes(presentation.entry);
  const route = routes.find(({ target }) => connectionRouteId(target) === routeId);
  if (presentation === null || route === undefined) {
    return (
      <>
        <NavigationBar itemStyle="standard" />
        <SettingsPage>
          <Note>{m(msg("This route is no longer saved on this device."))}</Note>
        </SettingsPage>
      </>
    );
  }
  return <Route presentation={presentation} routes={routes} route={route} />;
}

const failureText = (result: Extract<AtomCommandResult<unknown, unknown>, { _tag: "Failure" }>) =>
  errorDisplayMessage(squashAtomCommandFailure(result), mNow) ??
  mNow(msg("The action could not be completed. Try again."));

function Route(props: {
  readonly presentation: EnvironmentPresentation;
  readonly routes: ReadonlyArray<ConnectionRoute>;
  readonly route: ConnectionRoute;
}) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation();
  const { presentation, routes, route } = props;
  const { environmentId } = presentation.entry.target;
  const routeId = connectionRouteId(route.target);
  const label = connectionRouteLabelText(route, m);
  const address = connectionRouteAddress(route);
  const access = useEnvironmentAccess(presentation);
  const relay = route.target._tag === "RelayConnectionTarget";
  // Only the address someone typed can change; T3 Connect keeps the others current.
  const editable = canEditRouteAddress(presentation.entry, routeId);
  const saved = routeHttpBaseUrl(route) ?? "";
  const [draft, setDraft] = useAtom(environmentDraftAtom(environmentId, `address:${routeId}`));
  const [busy, setBusy] = useState<"save" | "pair" | null>(null);
  const changed = editable && draft !== null && draft.trim() !== "" && draft.trim() !== saved;
  const save = async () => {
    if (draft === null || busy !== null) return;
    dismissKeyboard();
    setBusy("save");
    const result = await runAtomCommand(
      appAtomRegistry,
      updateBearerConnection,
      { environmentId, httpBaseUrl: draft.trim() },
      { reportFailure: false },
    );
    setBusy(null);
    if (result._tag === "Success") {
      // An address typed while this one was saved is kept.
      setDraft((current) => (current === draft ? null : current));
      if (navigation.isFocused()) navigation.goBack();
    } else if (!isAtomCommandInterrupted(result)) {
      void showReason(mNow(msg("Address not saved")), failureText(result));
    }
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
    const result = await runAtomCommand(
      appAtomRegistry,
      pairRouteDirectly,
      { environmentId, routeId },
      { reportFailure: false },
    );
    setBusy(null);
    if (result._tag === "Success") {
      // The route is saved anew under its own sign-in, so this page's one is gone.
      if (navigation.isFocused()) navigation.goBack();
    } else if (!isAtomCommandInterrupted(result)) {
      void showReason(mNow(msg("Could not pair directly")), failureText(result));
    }
  };
  const remove = async () => {
    const confirmed = await confirm({
      title: m(msg`Remove ${{ route: label }}?`),
      message: address ?? "",
      confirmText: m(msg("Remove")),
      destructive: true,
    });
    if (!confirmed) return;
    const result = await runAtomCommand(
      appAtomRegistry,
      environmentCatalog.removeRoute,
      { environmentId, routeId },
      { reportFailure: false },
    );
    if (result._tag === "Success") {
      if (navigation.isFocused()) navigation.goBack();
    } else if (!isAtomCommandInterrupted(result)) {
      void showReason(mNow(msg("Could not remove the route")), failureText(result));
    }
  };

  // The order without dragging, for screen readers.
  const ids = routes.map(({ target }) => connectionRouteId(target));
  const index = ids.indexOf(routeId);
  const moves = rowMoves({ index, count: ids.length }).map(({ id, title, to }) => ({
    id,
    title: m(title),
    icon: id === "up" || id === "top" ? "arrow.up" : "arrow.down",
    onPress: () => {
      const next = ids.filter((other) => other !== routeId);
      next.splice(to, 0, routeId);
      void runAtomCommand(appAtomRegistry, environmentCatalog.reorderRoutes, {
        environmentId,
        routeIds: next,
      });
    },
  }));

  return (
    <>
      <NavigationBar
        itemStyle="standard"
        title={{ text: label }}
        {...(moves.length === 0 || changed
          ? {}
          : { menu: { title: m(msg("Route order")), items: moves } })}
        {...(changed
          ? {
              confirm: {
                label: m(msg("Save")),
                busyLabel: busy === "save" ? m(msg("Saving…")) : undefined,
                onPress: () => void save(),
              },
            }
          : {})}
      />
      <SettingsPage lazy>
        <GroupedSection
          key="route"
          separated
          {...(isPairedOverConnect(route)
            ? {
                footer: m(msg("Removed when you sign out of CabriCode Cloud or switch accounts.")),
              }
            : {})}
        >
          {editable ? (
            <FieldRow
              key="address"
              grouped
              label={m(msg("Address"))}
              placeholder="192.168.1.100:8080"
              defaultValue={draft ?? saved}
              verbatim
              disabled={busy !== null}
              onChange={setDraft}
            />
          ) : address === null ? null : (
            <GroupedRow key="address" title={m(msg("Address"))} detail={address} />
          )}
          <GroupedRow
            key="added"
            title={m(msg({ context: "how a route was added" })`Added`)}
            detail={
              relay
                ? m(msg`By ${{ product: "CabriCode Cloud" }}`)
                : isLearned(route)
                  ? m(msg({ context: "how a route was added" })`Automatically`)
                  : isPairedOverConnect(route)
                    ? m(msg("Paired directly"))
                    : m(msg({ context: "how a route was added" })`By pairing`)
            }
          />
        </GroupedSection>
        {canPair ? (
          <GroupedSection
            key="pair"
            footer={m(
              msg("Pair directly to keep working on this route when CabriCode Cloud is down."),
            )}
          >
            <GroupedRow
              icon="link"
              title={busy === "pair" ? m(msg("Pairing…")) : m(msg("Pair directly"))}
              accessory={busy === "pair" ? <ActivityIndicator /> : undefined}
              disabled={busy !== null}
              onPress={() => void pair()}
            />
          </GroupedSection>
        ) : null}
        {canRemoveRoute(routes, route) ? (
          <GroupedSection key="remove">
            <GroupedRow
              icon="trash"
              title={m(msg("Remove route"))}
              tint={theme.danger}
              disabled={busy !== null}
              onPress={() => void remove()}
            />
          </GroupedSection>
        ) : null}
      </SettingsPage>
    </>
  );
}
