import { useAtomValue } from "@effect/atom-react";
import {
  botSyncAgeSeconds,
  deriveBotSyncPresentation,
} from "@t3tools/client-runtime/state/bot-sync";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  type BotSyncCandidate,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Notice } from "../../components/ui/Notice";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { botSync } from "../../state/botSync";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { openSettings } from "../settings/settings-navigation";

function formatAgeLabel(
  gt: ReturnType<typeof useGT>,
  iso: string | null,
  serverNowMs: number,
): string {
  const seconds = botSyncAgeSeconds(iso, serverNowMs);
  if (seconds === null) return gt`Never`;
  if (seconds < 60) return gt`${{ seconds }}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return gt`${{ minutes }}m ago`;
  const hours = Math.floor(minutes / 60);
  return gt`${{ hours }}h ago`;
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof error.message === "string" &&
    error.message.trim().length > 0
  ) {
    return error.message;
  }
  return fallback;
}

export function BotSyncSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environments } = useEnvironments();
  const status = useAtomValue(botSync.statusValueAtom(props.environmentId));
  const canConfigurePair = useEnvironmentScope(props.environmentId, AuthAccessWriteScope);
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);

  const runRefresh = useAtomCommand(botSync.refreshStatus, {
    label: "refresh bot sync status",
    reportFailure: false,
  });
  const runLoadCandidates = useAtomCommand(botSync.loadCandidates, {
    label: "load bot sync candidates",
    reportFailure: false,
  });
  const runPair = useAtomCommand(botSync.pair, {
    label: "pair bot failover",
    reportFailure: false,
  });
  const runUnpair = useAtomCommand(botSync.unpair, {
    label: "unpair bot failover",
    reportFailure: false,
  });
  const runFailover = useAtomCommand(botSync.failover, {
    label: "switch bot primary",
    reportFailure: false,
  });
  const runSyncNow = useAtomCommand(botSync.syncNow, {
    label: "sync bot now",
    reportFailure: false,
  });

  const [candidates, setCandidates] = useState<ReadonlyArray<BotSyncCandidate> | null>(null);
  const [candidatesLoaded, setCandidatesLoaded] = useState(false);
  const [selectedPeerId, setSelectedPeerId] = useState<EnvironmentId | null>(null);
  const [preferredPrimaryChoice, setPreferredPrimaryChoice] = useState<"local" | "peer">("local");
  const [autoFailover, setAutoFailover] = useState(true);
  const [autoFailback, setAutoFailback] = useState(false);
  const [gitAutoPush, setGitAutoPush] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmUnpair, setConfirmUnpair] = useState(false);
  const [confirmForceTakeover, setConfirmForceTakeover] = useState(false);
  const loadingCandidates = canConfigurePair && !candidatesLoaded;

  const loadInitial = useEffectEvent((targetEnvironmentId: EnvironmentId) => {
    void runRefresh(targetEnvironmentId);
    if (canConfigurePair) {
      void runLoadCandidates(targetEnvironmentId).then((result) => {
        setCandidatesLoaded(true);
        if (result._tag === "Success") {
          setCandidates(result.value.candidates);
        }
      });
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads latest server status and eligible peer links when the sheet opens
  useEffect(() => {
    loadInitial(props.environmentId);
  }, [props.environmentId]);

  const labelOf = (id: EnvironmentId | null, fallback?: string | null) => {
    if (id === null) return gt`Unknown`;
    return environments.find((entry) => entry.environmentId === id)?.label ?? fallback ?? id;
  };

  const eligibleCandidates = (candidates ?? []).filter((candidate) => candidate.eligible);
  const effectivePeerId =
    selectedPeerId !== null && eligibleCandidates.some((c) => c.environmentId === selectedPeerId)
      ? selectedPeerId
      : (eligibleCandidates[0]?.environmentId ?? null);

  const presentation = deriveBotSyncPresentation(status);
  const serverNowMs = status ? Date.parse(status.serverTime) : 0;

  const handlePair = () => {
    if (effectivePeerId === null) return;
    setBusyAction("pair");
    setActionError(null);
    void runPair({
      environmentId: props.environmentId,
      request: {
        peerEnvironmentId: effectivePeerId,
        preferredPrimaryId:
          preferredPrimaryChoice === "local" ? props.environmentId : effectivePeerId,
        autoFailover,
        autoFailback,
        gitAutoPush,
      },
    }).then((result) => {
      setBusyAction(null);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        setActionError(
          errorMessage(squashAtomCommandFailure(result), gt`Could not enable bot sync.`),
        );
      }
    });
  };

  const handleSyncNow = () => {
    setBusyAction("sync");
    setActionError(null);
    void runSyncNow(props.environmentId).then((result) => {
      setBusyAction(null);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        setActionError(
          errorMessage(squashAtomCommandFailure(result), gt`Could not sync right now.`),
        );
      }
    });
  };

  const handleFailover = (action: "promote-local" | "handover-to-peer", force?: boolean) => {
    setBusyAction("failover");
    setActionError(null);
    setConfirmForceTakeover(false);
    void runFailover({
      environmentId: props.environmentId,
      request: { action, ...(force ? { force: true } : {}) },
    }).then((result) => {
      setBusyAction(null);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        setActionError(
          errorMessage(squashAtomCommandFailure(result), gt`Could not switch the primary machine.`),
        );
      }
    });
  };

  const handleUnpair = () => {
    setBusyAction("unpair");
    setActionError(null);
    setConfirmUnpair(false);
    void runUnpair(props.environmentId).then((result) => {
      setBusyAction(null);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        setActionError(
          errorMessage(squashAtomCommandFailure(result), gt`Could not disconnect pair.`),
        );
      }
    });
  };

  const selectedPeerLabel =
    eligibleCandidates.find((candidate) => candidate.environmentId === effectivePeerId)?.label ??
    gt`Paired machine`;

  return (
    <Sheet title={gt`Bot sync & failover`} onClose={props.onClose}>
      <SheetScrollView className="flex-1" contentContainerClassName="gap-5 px-4 pt-3">
        {status === null ? (
          <View className="items-center gap-3 py-8">
            <AppActivityIndicator />
            <Text textRole="footnote" className="text-foreground-muted">
              {gt`Loading bot sync status…`}
            </Text>
          </View>
        ) : !status.enabled || status.role === null ? (
          <>
            <Notice
              message={
                status.enabled
                  ? gt`File sync is active, but automatic failover is not configured yet. Choose a preferred primary below to enable bidirectional failover.`
                  : gt`Automatic bot sync and failover are off. Pair this machine with a linked full-access machine so your bot continues automatically if this machine goes offline.`
              }
            />

            {!canConfigurePair ? (
              <Text textRole="footnote" className="px-2 text-foreground-muted">
                {gt`You need access-management permission on this machine to pair bot failover.`}
              </Text>
            ) : loadingCandidates ? (
              <View className="flex-row items-center gap-2 px-2 py-2">
                <AppActivityIndicator />
                <Text textRole="footnote" className="text-foreground-muted">
                  {gt`Checking linked machines…`}
                </Text>
              </View>
            ) : eligibleCandidates.length === 0 ? (
              <View className="gap-3">
                <Text textRole="footnote" className="px-2 text-foreground-muted">
                  {gt`No eligible full-access peer link found. Link another machine with full-access first.`}
                </Text>
                <Button
                  label={gt`Manage environments`}
                  fullWidth
                  onPress={() => {
                    props.onClose();
                    openSettings(navigation, "SettingsEnvironments");
                  }}
                />
              </View>
            ) : (
              <>
                <ListSection title={gt`Pair with machine`}>
                  {eligibleCandidates.map((candidate, index) => (
                    <ListChoiceRow
                      key={candidate.environmentId}
                      label={candidate.label}
                      separated={index > 0}
                      selected={candidate.environmentId === effectivePeerId}
                      onPress={() => setSelectedPeerId(candidate.environmentId)}
                    />
                  ))}
                </ListSection>

                <ListSection title={gt`Preferred primary`}>
                  <ListChoiceRow
                    label={labelOf(props.environmentId)}
                    selected={preferredPrimaryChoice === "local"}
                    onPress={() => setPreferredPrimaryChoice("local")}
                  />
                  <ListChoiceRow
                    label={selectedPeerLabel}
                    separated
                    selected={preferredPrimaryChoice === "peer"}
                    onPress={() => setPreferredPrimaryChoice("peer")}
                  />
                </ListSection>

                <ListSection title={gt`Options`}>
                  <ListToggleRow
                    label={gt`Automatic failover (120s timeout)`}
                    value={autoFailover}
                    onValueChange={setAutoFailover}
                  />
                  <ListToggleRow
                    label={gt`Auto-return to preferred primary`}
                    value={autoFailback}
                    onValueChange={setAutoFailback}
                  />
                  <ListToggleRow
                    label={gt`Periodic git push of bot repo`}
                    value={gitAutoPush}
                    onValueChange={setGitAutoPush}
                  />
                </ListSection>

                <Button
                  label={gt`Enable sync & failover`}
                  tone="primary"
                  fullWidth
                  loading={busyAction === "pair"}
                  disabled={effectivePeerId === null || busyAction !== null}
                  onPress={handlePair}
                />
              </>
            )}
          </>
        ) : (
          <>
            {status.lastSyncError !== null ? (
              <Notice
                tone="danger"
                message={gt`Last sync error: ${{ error: status.lastSyncError }}`}
              />
            ) : presentation?.kind === "peer-offline" ? (
              <Notice tone="danger" message={gt`Paired machine is currently unreachable.`} />
            ) : presentation?.kind === "stale" ? (
              <Notice message={gt`Bot sync has not completed recently.`} />
            ) : null}

            <ListSection title={gt`Status`}>
              <ListRowLayout
                label={gt`Current primary`}
                detail={`${labelOf(status.primaryEnvironmentId)} (#${status.epoch})`}
              />
              <ListRowLayout
                label={gt`This machine`}
                detail={
                  status.role === "primary"
                    ? status.fencing
                      ? gt`Primary (fencing)`
                      : gt`Primary`
                    : gt`Standby`
                }
              />
              <ListRowLayout
                label={gt`Paired peer`}
                detail={`${labelOf(status.peerEnvironmentId, status.peerLabel)} · ${
                  status.peerConnection === "connected"
                    ? gt`Connected`
                    : status.peerConnection === "unreachable"
                      ? gt`Unreachable`
                      : gt`Unknown`
                }`}
              />
              <ListRowLayout
                label={gt`Last sync`}
                detail={formatAgeLabel(gt, status.lastSyncAt, serverNowMs)}
              />
              <ListRowLayout
                label={gt`Last heartbeat`}
                detail={formatAgeLabel(gt, status.lastHeartbeatAt, serverNowMs)}
              />
              <ListRowLayout
                label={gt`Schedules`}
                detail={gt`${{ schedules: status.scheduledTaskCount }} tasks · ${{ queued: status.pendingRunCount }} queued`}
              />
            </ListSection>

            {canOperate ? (
              <View className="gap-2.5">
                <Button
                  label={gt`Sync now`}
                  fullWidth
                  loading={busyAction === "sync"}
                  disabled={busyAction !== null}
                  onPress={handleSyncNow}
                />
                {status.role === "primary" ? (
                  <Button
                    label={gt`Hand over to ${{ peer: labelOf(status.peerEnvironmentId, status.peerLabel) }}`}
                    fullWidth
                    loading={busyAction === "failover"}
                    disabled={busyAction !== null || status.peerConnection !== "connected"}
                    onPress={() => handleFailover("handover-to-peer")}
                  />
                ) : status.peerConnection === "connected" ? (
                  <Button
                    label={gt`Make this machine primary`}
                    fullWidth
                    loading={busyAction === "failover"}
                    disabled={busyAction !== null}
                    onPress={() => handleFailover("promote-local")}
                  />
                ) : confirmForceTakeover ? (
                  <View className="gap-2">
                    <Notice
                      tone="danger"
                      message={gt`The paired primary cannot be reached. Promote this machine now?`}
                    />
                    <Button
                      label={gt`Take over now`}
                      tone="danger"
                      fullWidth
                      loading={busyAction === "failover"}
                      disabled={busyAction !== null}
                      onPress={() => handleFailover("promote-local", true)}
                    />
                    <Button
                      label={gt`Cancel`}
                      tone="text"
                      fullWidth
                      onPress={() => setConfirmForceTakeover(false)}
                    />
                  </View>
                ) : (
                  <Button
                    label={gt`Force takeover`}
                    tone="danger"
                    fullWidth
                    disabled={busyAction !== null}
                    onPress={() => setConfirmForceTakeover(true)}
                  />
                )}
              </View>
            ) : null}

            {canConfigurePair ? (
              confirmUnpair ? (
                <View className="gap-2">
                  <Notice
                    message={gt`Disconnect this pair? Your bot conversation and files are kept on both machines.`}
                  />
                  <Button
                    label={gt`Disconnect pair`}
                    tone="danger"
                    fullWidth
                    loading={busyAction === "unpair"}
                    disabled={busyAction !== null}
                    onPress={handleUnpair}
                  />
                  <Button
                    label={gt`Cancel`}
                    tone="text"
                    fullWidth
                    onPress={() => setConfirmUnpair(false)}
                  />
                </View>
              ) : (
                <Button
                  label={gt`Disconnect pair`}
                  tone="text"
                  fullWidth
                  disabled={busyAction !== null}
                  onPress={() => setConfirmUnpair(true)}
                />
              )
            ) : null}
          </>
        )}

        {actionError !== null ? <Notice tone="danger" message={actionError} /> : null}
      </SheetScrollView>
    </Sheet>
  );
}
