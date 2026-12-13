/* oxlint-disable t3code/no-untranslated-copy -- Device approval copy (fork) builds sentences from parts and stays English until it is rewritten for translation. */
import { useAtomValue } from "@effect/atom-react";
import type { PendingElevationRequest } from "@t3tools/client-runtime/state/elevation";
import { EnvironmentId } from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { BackHandler, Modal, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { appAtomRegistry } from "../../state/atom-registry";
import { elevation } from "../../state/elevation";
import { androidLockScreen } from "../agent-awareness/androidNotifications";
import { ElevationApprovalCard } from "./ElevationApprovalCard";
import { ELEVATION_SETTLE_MS } from "./elevationApproval";
import {
  elevationLockScreenAtom,
  lockScreenRequestState,
  openElevationApproval,
  pendingRequestForNotificationIntent,
} from "./elevationApprovalTarget";

// The request normally arrives with the connection; past this it was answered or expired.
const ARRIVAL_TIMEOUT_MS = 15_000;

function leaveLockScreen(): void {
  appAtomRegistry.set(elevationLockScreenAtom, null);
  androidLockScreen.leave();
}

/**
 * A sudo push opened from the lock screen. The app is showing over the lock screen only for this
 * request, so this covers everything else and leaves as soon as the request is answered or gone.
 */
export function ElevationLockScreen() {
  const session = useAtomValue(elevationLockScreenAtom);
  if (session === null) return null;
  return <LockScreenRequest key={session.intent.tappedAt} />;
}

function LockScreenRequest() {
  const session = useAtomValue(elevationLockScreenAtom);
  const pending = useAtomValue(elevation.pendingAcrossEnvironmentsAtom);
  const liveEnvironments = useAtomValue(elevation.liveEnvironmentsAtom);
  const endedByEnvironment = useAtomValue(elevation.endedAcrossEnvironmentsAtom);
  const insets = useSafeAreaInsets();
  const [now] = useState(() => Date.now());
  const [waitedOut, setWaitedOut] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- gives up waiting for the tapped request after a timer
  useEffect(() => {
    const timer = setTimeout(() => setWaitedOut(true), ARRIVAL_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, []);
  // Pin the first matched request ID so resolving it elsewhere never jumps to an older request.
  const [shown, setShown] = useState<PendingElevationRequest | null>(null);
  const found =
    session === null || shown !== null
      ? null
      : pendingRequestForNotificationIntent(session.intent, pending, now);
  const current =
    shown !== null
      ? (pending.find(
          (entry) =>
            entry.environmentId === shown.environmentId &&
            entry.request.requestId === shown.request.requestId,
        ) ?? null)
      : found === "expired"
        ? null
        : found;
  if (current !== null && current !== shown) setShown(current);
  const state = lockScreenRequestState({
    shown,
    current,
    live:
      session !== null && liveEnvironments.has(EnvironmentId.make(session.intent.environmentId)),
    ended: (shown && endedByEnvironment.get(shown.environmentId)) ?? [],
  });
  // Approved here: the card says "✓ Approved" itself, then leaves.
  const [held, setHeld] = useState<PendingElevationRequest | null>(null);
  const match = held ?? (state.kind === "pending" || state.kind === "ended" ? state.entry : null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- handles Android's back button while shown over the lock screen
  useEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      leaveLockScreen();
      return true;
    });
    return () => subscription.remove();
  }, []);

  // Answered on another device, or expired: the card says how for a moment, then leaves.
  const endedElsewhere = held === null && state.kind === "ended";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- leaves the lock screen a moment after its request ended elsewhere
  useEffect(() => {
    if (!endedElsewhere) return;
    const timer = setTimeout(leaveLockScreen, ELEVATION_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [endedElsewhere]);

  if (session === null) return null;

  const unlock = async (then?: () => void) => {
    if (!(await androidLockScreen.requestUnlock())) return;
    appAtomRegistry.set(elevationLockScreenAtom, null);
    if (then) then();
    else if (match !== null) {
      openElevationApproval({
        environmentId: match.environmentId,
        requestId: match.request.requestId,
      });
    }
  };

  return (
    <Modal visible animationType="fade" statusBarTranslucent onRequestClose={leaveLockScreen}>
      <View
        className="flex-1 justify-end gap-4 bg-screen px-4"
        style={{ paddingTop: insets.top + 16, paddingBottom: insets.bottom + 16 }}
      >
        <View className="flex-row items-center gap-1.5 self-center">
          <SymbolView
            name={{ ios: "lock", android: "lock" }}
            size={12}
            tintColorClassName="accent-icon"
          />
          <Text className="text-xs text-foreground-muted">Locked</Text>
        </View>
        <View className="gap-4 rounded-[20px] border border-border bg-card-alt p-4">
          {match !== null ? (
            <ElevationApprovalCard
              request={{
                environmentId: match.environmentId,
                requestId: match.request.requestId,
                threadId: match.request.threadId,
                decoded: match.decoded,
                explanation: match.request.explanation,
                changes: match.request.changes,
                driver: match.request.driver,
                raisedByT3: match.request.raisedByT3,
              }}
              {...(session.hideContent ? { hidden: { onUnlock: () => void unlock() } } : {})}
              ended={held === null && state.kind === "ended" ? state.ended : null}
              onApproving={(active) => setHeld(active ? match : null)}
              onAnswered={(decision) => {
                if (decision === "approve") setTimeout(leaveLockScreen, ELEVATION_SETTLE_MS);
                else leaveLockScreen();
              }}
              openChanges={(open) => void unlock(open)}
            />
          ) : (
            <>
              <Text className="text-base text-foreground">
                {found === "expired" || state.kind === "gone" || waitedOut
                  ? "This request isn't waiting anymore."
                  : "Getting the request…"}
              </Text>
              <Button label="Close" tone="secondary" fullWidth onPress={leaveLockScreen} />
            </>
          )}
        </View>
      </View>
    </Modal>
  );
}
