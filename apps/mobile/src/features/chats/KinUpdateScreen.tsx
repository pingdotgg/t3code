import { useAtomValue } from "@effect/atom-react";
import {
  KIN_APP_COPY,
  kinAppScreen,
  type KinAppScreen,
  type KinOverTheAir,
} from "@t3tools/client-runtime/kin/kinAppCopy";
import { kinAppGate } from "@t3tools/client-runtime/kin/kinAppGate";
import { KIN_APP_LEVEL } from "@t3tools/client-runtime/kin/kinAppLevel";
import { kinHostLink } from "@t3tools/client-runtime/kin/kinHost";
import type { KinAppRequirement } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useState } from "react";
import { Linking, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { appAtomRegistry } from "../../state/atom-registry";
import { isAppUpdateCheckAvailable, runAppUpdateCheck } from "../updates/app-updates";
import { kinClient } from "./state/kinClient";
import { kinHostAtom } from "./state/useKinHost";

const noRequirementAtom = Atom.make(AsyncResult.initial<KinAppRequirement, unknown>());

// Once per launch: a build without over-the-air updates goes straight to the store.
const overTheAirAtom = Atom.make<KinOverTheAir>(
  isAppUpdateCheckAvailable() ? "running" : "unavailable",
).pipe(Atom.keepAlive);
let overTheAirStarted = false;

function startOverTheAir() {
  if (overTheAirStarted || appAtomRegistry.get(overTheAirAtom) !== "running") return;
  overTheAirStarted = true;
  let last: string | undefined;
  const finish = () => appAtomRegistry.set(overTheAirAtom, "finished");
  void runAppUpdateCheck({
    applyMode: "immediate",
    onStateChange: (state) => {
      last = state;
    },
  }).then(
    // Still `restarting` means the update installed and the app is reloading into it.
    () => {
      if (last !== "restarting") finish();
    },
    finish,
  );
}

/** What the Kin home's place draws: the home, its loading state, or the update screen. */
export function useKinAppScreen(): KinAppScreen {
  const host = useAtomValue(kinHostAtom);
  const requirementAtom: Atom.Atom<AsyncResult.AsyncResult<KinAppRequirement, unknown>> =
    host._tag === "host"
      ? kinClient.appRequirement({ environmentId: host.environmentId, input: {} })
      : noRequirementAtom;
  const requirement = useAtomValue(requirementAtom);
  const overTheAir = useAtomValue(overTheAirAtom);
  return kinAppScreen({
    link: host._tag === "host" ? kinHostLink(host) : "offline",
    gate: kinAppGate({ requirement, ownLevel: KIN_APP_LEVEL }),
    overTheAir,
  });
}

/** Full screen, in place of the Kin home, when this app is older than the host accepts. */
export function KinUpdateScreen(props: {
  readonly screen: Extract<KinAppScreen, { _tag: "updating" | "store" | "noLink" }>;
}) {
  const { screen } = props;
  const updating = screen._tag === "updating";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the launch's one over-the-air check, which reloads the app when it installs
  useEffect(() => {
    if (updating) startOverTheAir();
  }, [updating]);
  return (
    <View collapsable={false} className="flex-1 bg-screen">
      <NativeStackScreenOptions options={{ headerTitle: undefined }} />
      <AppBar title="Avalon Flow" />
      <ScreenContent surface="screen">
        <ScreenScrollView
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{ flexGrow: 1, justifyContent: "center", padding: 16 }}
        >
          {screen._tag === "updating" ? (
            <View className="items-center">
              <AppActivityIndicator />
              <EmptyState
                variant="plain"
                title={KIN_APP_COPY.updating.title}
                detail={KIN_APP_COPY.updating.detail}
              />
            </View>
          ) : (
            <EmptyState
              variant="plain"
              title={KIN_APP_COPY.update.title}
              detail={KIN_APP_COPY.update.detail}
              action={
                screen._tag === "store" ? (
                  <KinUpdateAction link={screen.link} label={screen.label} />
                ) : (
                  <KinUpdateLine text={KIN_APP_COPY.update.noLink} />
                )
              }
            />
          )}
        </ScreenScrollView>
      </ScreenContent>
    </View>
  );
}

function KinUpdateAction(props: { readonly link: string; readonly label: string }) {
  const [openFailed, setOpenFailed] = useState(false);
  const open = () => {
    setOpenFailed(false);
    Linking.openURL(props.link).catch(() => setOpenFailed(true));
  };
  return (
    <View className="items-center gap-3">
      <Button tone="primary" label={props.label} onPress={open} />
      {openFailed ? <KinUpdateLine text={KIN_APP_COPY.update.openFailed} danger /> : null}
      <KinUpdateLine text={KIN_APP_COPY.update.alreadyUpdated} />
    </View>
  );
}

function KinUpdateLine(props: { readonly text: string; readonly danger?: boolean }) {
  return (
    <AppText
      textRole="footnote"
      accessibilityLiveRegion={props.danger === true ? "polite" : "none"}
      className={
        props.danger === true
          ? "text-center font-sans text-danger-foreground"
          : "text-center font-sans text-foreground-muted"
      }
    >
      {props.text}
    </AppText>
  );
}
