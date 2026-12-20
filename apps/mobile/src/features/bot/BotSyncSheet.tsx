import { useAtomValue } from "@effect/atom-react";
import {
  BOT_SYNC_INELIGIBLE_NO_BOT,
  BOT_SYNC_INELIGIBLE_PAIRED_ELSEWHERE,
  BOT_SYNC_INELIGIBLE_UNSUPPORTED_VERSION,
  botSyncAgeSeconds,
  deriveBotSyncPresentation,
  resolveBotSyncCandidates,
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
import { part, plural, useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { Platform, View } from "react-native";
import { useResolveClassNames } from "uniwind";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { Notice } from "../../components/ui/Notice";
import { RowPressable } from "../../components/ui/RowPressable";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { cn } from "../../lib/cn";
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

function formatAutoFailoverDescription(
  gt: ReturnType<typeof useGT>,
  failoverTimeoutSeconds: number,
): string {
  if (failoverTimeoutSeconds >= 60 && failoverTimeoutSeconds % 60 === 0) {
    const minutes = Math.floor(failoverTimeoutSeconds / 60);
    return gt`If the running machine stops replying for ${plural({ minutes }, { one: part`${{ minutes }} minute`, other: part`${{ minutes }} minutes` })}, the other machine takes over.`;
  }
  return gt`If the running machine stops replying for ${{ seconds: failoverTimeoutSeconds }} seconds, the other machine takes over.`;
}

function formatAutoSwitchSummary(
  gt: ReturnType<typeof useGT>,
  enabled: boolean,
  failoverTimeoutSeconds: number,
): string {
  if (!enabled) return gt`Off (manual only)`;
  if (failoverTimeoutSeconds >= 60 && failoverTimeoutSeconds % 60 === 0) {
    const minutes = Math.floor(failoverTimeoutSeconds / 60);
    return gt`On (after ${{ minutes }}m offline)`;
  }
  return gt`On (after ${{ seconds: failoverTimeoutSeconds }}s offline)`;
}

function formatIneligibleReason(gt: ReturnType<typeof useGT>, reason: string | null): string {
  switch (reason) {
    case "Requires full-access peer link":
      return gt`Needs full-access link`;
    case "Peer link expired":
      return gt`Link expired`;
    case "Peer is currently unreachable":
      return gt`Offline right now`;
    case BOT_SYNC_INELIGIBLE_UNSUPPORTED_VERSION:
      return gt`Needs T3 Code update`;
    case BOT_SYNC_INELIGIBLE_NO_BOT:
      return gt`Bot not set up`;
    case BOT_SYNC_INELIGIBLE_PAIRED_ELSEWHERE:
      return gt`Paired with another machine`;
    default:
      return reason ?? gt`Not available`;
  }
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

function SetupCheckboxRow(props: {
  readonly label: string;
  readonly description: string;
  readonly checked: boolean;
  readonly separated?: boolean;
  readonly disabled?: boolean;
  readonly onToggle: (next: boolean) => void;
}) {
  const rippleStyle = useResolveClassNames("bg-subtle-strong");
  return (
    <RowPressable
      accessibilityRole="checkbox"
      accessibilityLabel={props.label}
      accessibilityHint={props.description}
      accessibilityState={{ checked: props.checked, disabled: Boolean(props.disabled) }}
      disabled={props.disabled}
      onPress={() => props.onToggle(!props.checked)}
      android_ripple={{ color: rippleStyle.backgroundColor }}
      unstable_pressDelay={Platform.OS === "android" ? 50 : undefined}
      className={cn("bg-grouped-card", props.separated && "border-t border-border-subtle")}
    >
      <ListRowLayout
        label={props.label}
        description={props.description}
        disabled={props.disabled}
        accessory={
          <View
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            className={cn(
              "size-5.5 items-center justify-center rounded-md border",
              props.checked
                ? "border-primary bg-primary"
                : "border-foreground-muted bg-transparent",
            )}
          >
            {props.checked ? (
              <SymbolView
                name="checkmark"
                size={13}
                tintColorClassName="accent-primary-foreground"
                type="monochrome"
                weight="bold"
              />
            ) : null}
          </View>
        }
      />
    </RowPressable>
  );
}

function StatusCard(props: {
  readonly title: string;
  readonly lines: ReadonlyArray<string>;
  readonly tone: "warning" | "danger" | "default";
}) {
  return (
    <View
      className={cn(
        "gap-1.5 rounded-2xl border px-3.5 py-3",
        props.tone === "danger"
          ? "border-danger-border bg-danger"
          : props.tone === "warning"
            ? "border-warning-border bg-warning"
            : "border-border bg-card",
      )}
    >
      <Text
        textRole="footnote"
        className={cn(
          "font-t3-semibold",
          props.tone === "danger"
            ? "text-danger-foreground"
            : props.tone === "warning"
              ? "text-warning-foreground"
              : "text-foreground",
        )}
      >
        {props.title}
      </Text>
      {props.lines.map((line) => (
        <Text
          key={line}
          textRole="footnote"
          className={
            props.tone === "danger"
              ? "text-danger-foreground"
              : props.tone === "warning"
                ? "text-warning-foreground"
                : "text-foreground-muted"
          }
        >
          {line}
        </Text>
      ))}
    </View>
  );
}

export function BotSyncSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environments, presentationById } = useEnvironments();
  const status = useAtomValue(botSync.statusValueAtom(props.environmentId));
  const canConfigurePair = useEnvironmentScope(props.environmentId, AuthAccessWriteScope);
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const rippleStyle = useResolveClassNames("bg-subtle-strong");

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
  const [unavailableOpen, setUnavailableOpen] = useState(false);
  const loadingCandidates = canConfigurePair && !candidatesLoaded;

  const loadInitial = useEffectEvent((targetEnvironmentId: EnvironmentId) => {
    void runRefresh(targetEnvironmentId);
    if (canConfigurePair) {
      void runLoadCandidates(targetEnvironmentId).then((result) => {
        setCandidatesLoaded(true);
        if (result._tag === "Success") {
          setCandidates(result.value.candidates);
        } else if (!isAtomCommandInterrupted(result)) {
          setActionError(
            errorMessage(
              squashAtomCommandFailure(result),
              gt`Could not load linked machines. Try again in a moment.`,
            ),
          );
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

  const resolvedCandidates = resolveBotSyncCandidates({
    candidates: candidates ?? [],
    currentPeerId: status?.peerEnvironmentId ?? null,
    hasBotOf: (candidateId) => {
      const serverConfig = presentationById.get(candidateId)?.serverConfig ?? null;
      return serverConfig === null ? null : serverConfig.bot !== undefined;
    },
  });
  const eligibleCandidates = resolvedCandidates.eligible;
  const ineligibleCandidates = resolvedCandidates.ineligible;
  const effectivePeerId =
    selectedPeerId !== null && eligibleCandidates.some((c) => c.environmentId === selectedPeerId)
      ? selectedPeerId
      : resolvedCandidates.defaultPeerId;

  const presentation = deriveBotSyncPresentation(status);
  const serverNowMs = status ? Date.parse(status.serverTime) : 0;
  const switching = busyAction === "failover";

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
          errorMessage(
            squashAtomCommandFailure(result),
            gt`Could not turn on bot sync. Try again in a moment.`,
          ),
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
          errorMessage(
            squashAtomCommandFailure(result),
            gt`Could not sync right now. Try again in a moment.`,
          ),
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
          errorMessage(
            squashAtomCommandFailure(result),
            gt`Could not move the bot to the other machine. Try again in a moment.`,
          ),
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
          errorMessage(
            squashAtomCommandFailure(result),
            gt`Could not disconnect bot sync. Try again in a moment.`,
          ),
        );
      }
    });
  };

  const localLabel = labelOf(props.environmentId);
  const selectedPeerLabel =
    eligibleCandidates.find((candidate) => candidate.environmentId === effectivePeerId)?.label ??
    gt`Second machine`;

  const peerName = status ? labelOf(status.peerEnvironmentId, status.peerLabel) : gt`Unknown`;
  const primaryName = status ? labelOf(status.primaryEnvironmentId) : gt`Unknown`;
  const preferredPrimaryName = status ? labelOf(status.preferredPrimaryId) : gt`Unknown`;
  const primaryIsLocal = status?.role === "primary";
  const standbyIsLocal = !primaryIsLocal;
  const standbyName = primaryIsLocal ? peerName : localLabel;
  const isFailoverActive =
    status !== null &&
    status.role === "primary" &&
    status.preferredPrimaryId !== null &&
    status.preferredPrimaryId !== status.environmentId;
  const peerOffline = status?.peerConnection === "unreachable";

  const activeBanner: {
    readonly tone: "warning" | "danger" | "default";
    readonly message: string;
  } | null =
    status === null || !status.enabled || status.role === null
      ? null
      : switching
        ? {
            tone: "default",
            message: gt`Moving the bot to the other machine. Wait a moment while chats and schedules sync.`,
          }
        : status.fencing
          ? {
              tone: "warning",
              message: gt`Checking with ${{ peer: peerName }} to confirm which machine should run the bot.`,
            }
          : peerOffline
            ? {
                tone: "danger",
                message: primaryIsLocal
                  ? gt`Cannot reach ${{ peer: peerName }}. This machine keeps running the bot, and changes will sync once it reconnects.`
                  : status.autoFailover
                    ? gt`Cannot reach ${{ peer: peerName }}. This machine will take over automatically if it stays offline.`
                    : gt`Cannot reach ${{ peer: peerName }}. Auto-switch is off, so use the button below if you want this machine to take over.`,
              }
            : status.lastSyncError !== null
              ? {
                  tone: "danger",
                  message: gt`Sync failed: ${{ error: status.lastSyncError }}`,
                }
              : isFailoverActive
                ? {
                    tone: "warning",
                    message: status.autoFailback
                      ? gt`This machine is running the bot in place of ${{ preferred: preferredPrimaryName }}. It will switch back automatically once ${{ preferred: preferredPrimaryName }} reconnects and catches up.`
                      : gt`This machine is running the bot in place of ${{ preferred: preferredPrimaryName }}. Move the bot back below when ${{ preferred: preferredPrimaryName }} is ready.`,
                  }
                : status.diverged
                  ? {
                      tone: "warning",
                      message: gt`Both machines changed while disconnected. The next sync merges them and keeps a backup copy.`,
                    }
                  : presentation?.kind === "stale"
                    ? {
                        tone: "warning",
                        message:
                          status.lastSyncAt === null
                            ? gt`Waiting for the first sync with ${{ peer: peerName }} to finish.`
                            : gt`Sync is taking longer than usual. Try syncing now.`,
                      }
                    : !status.autoFailover
                      ? {
                          tone: "warning",
                          message: gt`Sync is on, but auto-switch is off. You can still move the bot manually below.`,
                        }
                      : null;

  const primaryRoleDetail =
    status === null
      ? ""
      : switching
        ? gt`Handing off to the other machine…`
        : primaryIsLocal && isFailoverActive
          ? gt`Took over while the main machine was away.`
          : primaryIsLocal && status.fencing
            ? gt`Checking connection before resuming scheduled tasks.`
            : primaryIsLocal
              ? gt`This machine is running your bot right now.`
              : peerOffline
                ? gt`Cannot reach this machine right now.`
                : gt`Running your bot right now · Connected.`;

  const standbyRoleDetail =
    status === null
      ? ""
      : switching
        ? gt`Getting ready to run the bot…`
        : standbyIsLocal
          ? status.autoFailover
            ? gt`Ready to take over if the other machine stops.`
            : gt`Synced and waiting (manual switch only).`
          : peerOffline
            ? gt`Offline right now. Cannot take over until it reconnects.`
            : isFailoverActive
              ? gt`Reconnected · Ready to take the bot back.`
              : status.autoFailover
                ? gt`Ready to take over if this machine stops · Connected.`
                : gt`Synced and waiting · Connected.`;

  const primaryDotClass =
    !primaryIsLocal && peerOffline
      ? "bg-danger-foreground"
      : isFailoverActive || status?.fencing
        ? "bg-warning-foreground"
        : "bg-adaptive-emerald-600-400";

  const standbyDotClass =
    !standbyIsLocal && peerOffline ? "bg-danger-foreground" : "bg-foreground-muted";

  return (
    <Sheet title={gt`Bot sync & auto-switch`} onClose={props.onClose}>
      <SheetScrollView className="flex-1" contentContainerClassName="gap-4 px-4 pt-3 pb-6">
        {status === null ? (
          <View className="items-center gap-3 py-8">
            <AppActivityIndicator />
            <Text textRole="footnote" className="text-foreground-muted">
              {gt`Loading bot sync status…`}
            </Text>
          </View>
        ) : !status.enabled || status.role === null ? (
          <>
            <StatusCard
              tone="warning"
              title={gt`Right now`}
              lines={
                status.enabled
                  ? [
                      status.peerEnvironmentId !== null
                        ? gt`Chats and files already sync with ${{ peer: peerName }}, but auto-switch is still off.`
                        : gt`File sync is on, but auto-switch is still off.`,
                    ]
                  : [
                      gt`Only this machine runs the bot. Connect a second machine so it keeps working if this one goes offline.`,
                    ]
              }
            />

            {!canConfigurePair ? (
              <Text textRole="footnote" className="px-2 text-foreground-muted">
                {gt`You need access-management permission on this machine to turn on bot sync.`}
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
                  {gt`No other machine is ready to connect yet. Link another updated machine with full access in Connections settings.`}
                </Text>
                {ineligibleCandidates.length > 0 ? (
                  <ListSection title={gt`Unavailable machines`}>
                    {ineligibleCandidates.map((candidate, index) => (
                      <View
                        key={candidate.environmentId}
                        className={index > 0 ? "border-t border-border-subtle" : undefined}
                      >
                        <ListRowLayout
                          label={candidate.label}
                          detail={formatIneligibleReason(gt, candidate.ineligibleReason)}
                        />
                      </View>
                    ))}
                  </ListSection>
                ) : null}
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
                <View className="gap-0.5 px-2 pt-1">
                  <Text textRole="headline" className="font-t3-semibold text-foreground">
                    {status.enabled ? gt`Set up auto-switch` : gt`Set up sync & auto-switch`}
                  </Text>
                  <Text textRole="footnote" className="text-foreground-muted">
                    {gt`Nothing changes until you press the button below.`}
                  </Text>
                </View>

                <ListSection
                  title={gt`Second machine`}
                  footer={gt`Shares bot chats and files with this machine.`}
                >
                  {eligibleCandidates.map((candidate, index) => (
                    <ListChoiceRow
                      key={candidate.environmentId}
                      label={candidate.label}
                      description={
                        candidate.environmentId === status.peerEnvironmentId
                          ? gt`Syncing files`
                          : undefined
                      }
                      separated={index > 0}
                      selected={candidate.environmentId === effectivePeerId}
                      onPress={() => setSelectedPeerId(candidate.environmentId)}
                    />
                  ))}
                </ListSection>

                {ineligibleCandidates.length > 0 ? (
                  <ListSection>
                    <RowPressable
                      accessibilityRole="button"
                      accessibilityState={{ expanded: unavailableOpen }}
                      onPress={() => setUnavailableOpen((open) => !open)}
                      android_ripple={{ color: rippleStyle.backgroundColor }}
                      className="bg-grouped-card"
                    >
                      <ListRowLayout
                        label={gt`${plural(
                          { count: ineligibleCandidates.length },
                          {
                            one: part`${{ count: ineligibleCandidates.length }} unavailable machine`,
                            other: part`${{ count: ineligibleCandidates.length }} unavailable machines`,
                          },
                        )}`}
                        accessory={
                          <SymbolView
                            name={unavailableOpen ? "chevron.up" : "chevron.down"}
                            size={14}
                            tintColorClassName="accent-icon-muted"
                          />
                        }
                      />
                    </RowPressable>
                    {unavailableOpen
                      ? ineligibleCandidates.map((candidate) => (
                          <View
                            key={candidate.environmentId}
                            className="border-t border-border-subtle"
                          >
                            <ListRowLayout
                              label={candidate.label}
                              detail={formatIneligibleReason(gt, candidate.ineligibleReason)}
                            />
                          </View>
                        ))
                      : null}
                  </ListSection>
                ) : null}

                <ListSection
                  title={gt`Which machine runs the bot normally?`}
                  footer={gt`The other machine stays ready and takes over if the main one stops.`}
                >
                  <ListChoiceRow
                    label={gt`${{ machine: localLabel }} (This machine)`}
                    description={
                      preferredPrimaryChoice === "local"
                        ? gt`Runs the bot normally`
                        : gt`Takes over if the other stops`
                    }
                    selected={preferredPrimaryChoice === "local"}
                    onPress={() => setPreferredPrimaryChoice("local")}
                  />
                  <ListChoiceRow
                    label={selectedPeerLabel}
                    description={
                      preferredPrimaryChoice === "peer"
                        ? gt`Runs the bot normally`
                        : gt`Takes over if the other stops`
                    }
                    separated
                    selected={preferredPrimaryChoice === "peer"}
                    onPress={() => setPreferredPrimaryChoice("peer")}
                  />
                </ListSection>

                <ListSection title={gt`Behavior when turned on`}>
                  <SetupCheckboxRow
                    label={gt`Take over automatically when offline`}
                    description={formatAutoFailoverDescription(gt, status.failoverTimeoutSeconds)}
                    checked={autoFailover}
                    onToggle={setAutoFailover}
                  />
                  <SetupCheckboxRow
                    label={gt`Return to the main machine automatically`}
                    description={gt`Moves the bot back once the main machine reconnects and finishes syncing.`}
                    checked={autoFailback}
                    separated
                    onToggle={setAutoFailback}
                  />
                  <SetupCheckboxRow
                    label={gt`Back up bot folder to Git regularly`}
                    description={gt`Uploads new commits in the bot folder to its remote repository automatically.`}
                    checked={gitAutoPush}
                    separated
                    onToggle={setGitAutoPush}
                  />
                </ListSection>

                <Button
                  label={
                    busyAction === "pair"
                      ? gt`Turning on…`
                      : status.enabled
                        ? gt`Turn on auto-switch`
                        : gt`Turn on sync & auto-switch`
                  }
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
            {activeBanner !== null ? (
              activeBanner.tone === "warning" ? (
                <StatusCard
                  tone="warning"
                  title={
                    isFailoverActive
                      ? gt`Running as backup`
                      : status.fencing
                        ? gt`Checking status…`
                        : !status.autoFailover
                          ? gt`Manual switch`
                          : gt`Sync notice`
                  }
                  lines={[activeBanner.message]}
                />
              ) : (
                <Notice
                  tone={activeBanner.tone === "danger" ? "danger" : "default"}
                  message={activeBanner.message}
                />
              )
            ) : null}

            <ListSection title={gt`Machine roles`}>
              <ListRowLayout
                leading={<View className={cn("size-2.5 rounded-full", primaryDotClass)} />}
                label={
                  primaryIsLocal ? gt`${{ machine: primaryName }} (This machine)` : primaryName
                }
                description={primaryRoleDetail}
                detail={isFailoverActive ? gt`Running as backup` : gt`Running bot now`}
              />
              <View className="border-t border-border-subtle">
                <ListRowLayout
                  leading={<View className={cn("size-2.5 rounded-full", standbyDotClass)} />}
                  label={
                    standbyIsLocal ? gt`${{ machine: standbyName }} (This machine)` : standbyName
                  }
                  description={standbyRoleDetail}
                  detail={isFailoverActive ? gt`Main machine` : gt`Backup machine`}
                />
              </View>
            </ListSection>

            <ListSection title={gt`Sync details`}>
              <ListRowLayout
                label={gt`Last sync`}
                detail={formatAgeLabel(gt, status.lastSyncAt, serverNowMs)}
              />
              <View className="border-t border-border-subtle">
                <ListRowLayout
                  label={gt`Last check`}
                  detail={formatAgeLabel(gt, status.lastHeartbeatAt, serverNowMs)}
                />
              </View>
              <View className="border-t border-border-subtle">
                <ListRowLayout
                  label={gt`Auto-switch`}
                  detail={formatAutoSwitchSummary(
                    gt,
                    status.autoFailover,
                    status.failoverTimeoutSeconds,
                  )}
                />
              </View>
              {status.autoFailback ? (
                <View className="border-t border-border-subtle">
                  <ListRowLayout label={gt`Auto-return`} detail={gt`On`} />
                </View>
              ) : null}
              <View className="border-t border-border-subtle">
                <ListRowLayout
                  label={gt`Scheduled tasks`}
                  detail={
                    status.pendingRunCount > 0
                      ? gt`${{ schedules: status.scheduledTaskCount }} tasks · ${{ queued: status.pendingRunCount }} queued`
                      : gt`${plural(
                          { count: status.scheduledTaskCount },
                          {
                            one: part`${{ count: status.scheduledTaskCount }} task`,
                            other: part`${{ count: status.scheduledTaskCount }} tasks`,
                          },
                        )}`
                  }
                />
              </View>
              {status.gitAutoPush ? (
                <View className="border-t border-border-subtle">
                  <ListRowLayout
                    label={gt`Git backup`}
                    detail={
                      status.lastGitPushError !== null
                        ? status.lastGitPushError
                        : status.lastGitPushAt !== null
                          ? formatAgeLabel(gt, status.lastGitPushAt, serverNowMs)
                          : gt`Up to date`
                    }
                  />
                </View>
              ) : null}
            </ListSection>

            {canOperate ? (
              <View className="gap-2.5">
                <Button
                  label={busyAction === "sync" ? gt`Syncing…` : gt`Sync now`}
                  fullWidth
                  loading={busyAction === "sync"}
                  disabled={busyAction !== null}
                  onPress={handleSyncNow}
                />
                {status.role === "primary" ? (
                  <Button
                    label={
                      switching
                        ? gt`Moving…`
                        : isFailoverActive
                          ? gt`Return bot to ${{ peer: peerName }}`
                          : gt`Move bot to ${{ peer: peerName }}`
                    }
                    fullWidth
                    loading={switching}
                    disabled={busyAction !== null || status.peerConnection !== "connected"}
                    onPress={() => handleFailover("handover-to-peer")}
                  />
                ) : status.peerConnection === "connected" ? (
                  <Button
                    label={switching ? gt`Moving…` : gt`Run bot here`}
                    fullWidth
                    loading={switching}
                    disabled={busyAction !== null}
                    onPress={() => handleFailover("promote-local")}
                  />
                ) : confirmForceTakeover ? (
                  <View className="gap-2">
                    <Notice
                      tone="danger"
                      message={gt`Cannot reach ${{ peer: peerName }}. Start running the bot on this machine right now?`}
                    />
                    <Button
                      label={gt`Yes, take over`}
                      tone="danger"
                      fullWidth
                      loading={switching}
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
                    label={gt`Take over now`}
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
                    message={gt`Stop syncing these two machines? Bot chats and files stay saved on both machines.`}
                  />
                  <Button
                    label={gt`Yes, disconnect`}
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
                  label={gt`Disconnect sync`}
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
