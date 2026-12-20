import { useAtomValue } from "@effect/atom-react";
import {
  botSyncAgeSeconds,
  deriveBotSyncPresentation,
  type BotSyncPresentation,
} from "@t3tools/client-runtime/state/bot-sync";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  type BotSyncCandidate,
  type BotSyncStatus,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowRightLeftIcon,
  CheckCircle2Icon,
  Link2Icon,
  RefreshCwIcon,
  SettingsIcon,
  ShieldAlertIcon,
  UnlinkIcon,
  WifiOffIcon,
} from "lucide-react";
import { useState } from "react";

import { botSync } from "../../state/botSync";
import { useEnvironmentIdentities } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Separator } from "../ui/separator";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";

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

function errorMessageFromUnknown(error: unknown, fallback: string): string {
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

function badgeVariantFor(
  presentation: BotSyncPresentation,
): "success" | "info" | "warning" | "error" {
  return presentation.tone;
}

function BadgeIcon({ kind }: { readonly kind: BotSyncPresentation["kind"] }) {
  switch (kind) {
    case "off":
    case "failover-off":
    case "stale":
    case "error":
      return <AlertTriangleIcon aria-hidden />;
    case "peer-offline":
      return <WifiOffIcon aria-hidden />;
    case "fencing":
      return <ShieldAlertIcon aria-hidden />;
    case "failover-active":
      return <ArrowRightLeftIcon aria-hidden />;
    case "healthy-primary":
      return <CheckCircle2Icon aria-hidden />;
    case "healthy-standby":
      return <RefreshCwIcon aria-hidden />;
  }
}

export function BotSyncControl({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const navigate = useNavigate();
  const identities = useEnvironmentIdentities();
  const status = useAtomValue(botSync.statusValueAtom(environmentId));
  const canConfigurePair = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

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

  const [open, setOpen] = useState(false);
  const [candidates, setCandidates] = useState<ReadonlyArray<BotSyncCandidate> | null>(null);
  const [loadingCandidates, setLoadingCandidates] = useState(false);
  const [selectedPeerId, setSelectedPeerId] = useState<EnvironmentId | null>(null);
  const [preferredPrimaryChoice, setPreferredPrimaryChoice] = useState<"local" | "peer">("local");
  const [autoFailover, setAutoFailover] = useState(true);
  const [autoFailback, setAutoFailback] = useState(false);
  const [gitAutoPush, setGitAutoPush] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmUnpair, setConfirmUnpair] = useState(false);
  const [confirmForceTakeover, setConfirmForceTakeover] = useState(false);

  const presentation = deriveBotSyncPresentation(status);
  if (status === null || presentation === null) return null;

  const labelOf = (id: EnvironmentId | null, fallbackLabel?: string | null) => {
    if (id === null) return gt`Unknown`;
    return (
      identities.find((identity) => identity.environmentId === id)?.label ?? fallbackLabel ?? id
    );
  };

  const serverNowMs = Date.parse(status.serverTime);
  const syncAge = formatAgeLabel(gt, status.lastSyncAt, serverNowMs);
  const heartbeatAge = formatAgeLabel(gt, status.lastHeartbeatAt, serverNowMs);
  const gitPushAge = formatAgeLabel(gt, status.lastGitPushAt, serverNowMs);
  const peerName = labelOf(status.peerEnvironmentId, status.peerLabel);
  const primaryName = labelOf(status.primaryEnvironmentId);

  const triggerLabel = (() => {
    switch (presentation.kind) {
      case "off":
        return gt`Sync off`;
      case "failover-off":
        return gt`Failover off`;
      case "fencing":
        return gt`Checking primary…`;
      case "peer-offline":
        return gt`Peer offline`;
      case "error":
        return gt`Sync error`;
      case "stale":
        return status.lastSyncAt === null ? gt`Never synced` : gt`Sync stale`;
      case "failover-active":
        return gt`Failover primary`;
      case "healthy-primary":
        return gt`Primary`;
      case "healthy-standby":
        return gt`Standby`;
    }
  })();

  const eligibleCandidates = (candidates ?? []).filter((candidate) => candidate.eligible);
  const effectivePeerId =
    selectedPeerId !== null && eligibleCandidates.some((c) => c.environmentId === selectedPeerId)
      ? selectedPeerId
      : (eligibleCandidates[0]?.environmentId ?? null);

  const needsSetup = !status.enabled || status.role === null;
  const loadPairingData = () => {
    setActionError(null);
    void runRefresh(environmentId);
    if (needsSetup && canConfigurePair) {
      setLoadingCandidates(true);
      void runLoadCandidates(environmentId).then((result) => {
        setLoadingCandidates(false);
        if (result._tag === "Success") {
          setCandidates(result.value.candidates);
        } else if (!isAtomCommandInterrupted(result)) {
          setActionError(
            errorMessageFromUnknown(
              squashAtomCommandFailure(result),
              gt`Could not load linked machines.`,
            ),
          );
        }
      });
    }
  };

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) {
      setConfirmUnpair(false);
      setConfirmForceTakeover(false);
      loadPairingData();
    }
  };

  const handlePair = () => {
    if (effectivePeerId === null) return;
    setBusyAction("pair");
    setActionError(null);
    void runPair({
      environmentId,
      request: {
        peerEnvironmentId: effectivePeerId,
        preferredPrimaryId: preferredPrimaryChoice === "local" ? environmentId : effectivePeerId,
        autoFailover,
        autoFailback,
        gitAutoPush,
      },
    }).then((result) => {
      setBusyAction(null);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        setActionError(
          errorMessageFromUnknown(squashAtomCommandFailure(result), gt`Could not enable bot sync.`),
        );
      }
    });
  };

  const handleSyncNow = () => {
    setBusyAction("sync");
    setActionError(null);
    void runSyncNow(environmentId).then((result) => {
      setBusyAction(null);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        setActionError(
          errorMessageFromUnknown(squashAtomCommandFailure(result), gt`Could not sync right now.`),
        );
      }
    });
  };

  const handleFailover = (action: "promote-local" | "handover-to-peer", force?: boolean) => {
    setBusyAction("failover");
    setActionError(null);
    setConfirmForceTakeover(false);
    void runFailover({
      environmentId,
      request: { action, ...(force ? { force: true } : {}) },
    }).then((result) => {
      setBusyAction(null);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        setActionError(
          errorMessageFromUnknown(
            squashAtomCommandFailure(result),
            gt`Could not switch the primary machine.`,
          ),
        );
      }
    });
  };

  const handleUnpair = () => {
    setBusyAction("unpair");
    setActionError(null);
    setConfirmUnpair(false);
    void runUnpair(environmentId).then((result) => {
      setBusyAction(null);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        setActionError(
          errorMessageFromUnknown(squashAtomCommandFailure(result), gt`Could not disconnect pair.`),
        );
      }
    });
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        render={
          <Badge
            render={<button type="button" />}
            size="control"
            variant={badgeVariantFor(presentation)}
            aria-label={gt`Bot sync status: ${{ label: triggerLabel }}`}
          />
        }
      >
        <BadgeIcon kind={presentation.kind} />
        <span className="truncate">{triggerLabel}</span>
        {status.enabled && !presentation.prominent && status.lastSyncAt !== null ? (
          <span className="opacity-75 @max-md:hidden">· {syncAge}</span>
        ) : null}
      </PopoverTrigger>
      <PopoverPopup align="start" width="md">
        <div className="flex flex-col gap-3 text-xs">
          <div className="flex items-center justify-between gap-2">
            <div className="font-medium text-foreground text-sm">{gt`Bot sync & failover`}</div>
            <Badge size="sm" variant={badgeVariantFor(presentation)}>
              {triggerLabel}
            </Badge>
          </div>

          {needsSetup ? (
            <BotSyncSetupPanel
              status={status}
              canConfigurePair={canConfigurePair}
              loadingCandidates={loadingCandidates}
              candidates={candidates}
              eligibleCandidates={eligibleCandidates}
              effectivePeerId={effectivePeerId}
              localLabel={labelOf(environmentId)}
              preferredPrimaryChoice={preferredPrimaryChoice}
              autoFailover={autoFailover}
              autoFailback={autoFailback}
              gitAutoPush={gitAutoPush}
              busyAction={busyAction}
              onSelectPeer={setSelectedPeerId}
              onSelectPreferred={setPreferredPrimaryChoice}
              onToggleAutoFailover={setAutoFailover}
              onToggleAutoFailback={setAutoFailback}
              onToggleGitAutoPush={setGitAutoPush}
              onPair={handlePair}
              onOpenConnections={() => {
                setOpen(false);
                void navigate({ to: "/settings/connections", hash: "remote-environments" });
              }}
            />
          ) : (
            <BotSyncActivePanel
              status={status}
              peerName={peerName}
              primaryName={primaryName}
              syncAge={syncAge}
              heartbeatAge={heartbeatAge}
              gitPushAge={gitPushAge}
              canConfigurePair={canConfigurePair}
              canOperate={canOperate}
              busyAction={busyAction}
              confirmUnpair={confirmUnpair}
              confirmForceTakeover={confirmForceTakeover}
              onSyncNow={handleSyncNow}
              onFailover={handleFailover}
              onAskForceTakeover={() => setConfirmForceTakeover(true)}
              onCancelForceTakeover={() => setConfirmForceTakeover(false)}
              onAskUnpair={() => setConfirmUnpair(true)}
              onCancelUnpair={() => setConfirmUnpair(false)}
              onUnpair={handleUnpair}
            />
          )}

          {actionError !== null ? (
            <div className="rounded-md bg-destructive/10 px-2.5 py-2 text-destructive-foreground">
              {actionError}
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function BotSyncSetupPanel(props: {
  readonly status: BotSyncStatus;
  readonly canConfigurePair: boolean;
  readonly loadingCandidates: boolean;
  readonly candidates: ReadonlyArray<BotSyncCandidate> | null;
  readonly eligibleCandidates: ReadonlyArray<BotSyncCandidate>;
  readonly effectivePeerId: EnvironmentId | null;
  readonly localLabel: string;
  readonly preferredPrimaryChoice: "local" | "peer";
  readonly autoFailover: boolean;
  readonly autoFailback: boolean;
  readonly gitAutoPush: boolean;
  readonly busyAction: string | null;
  readonly onSelectPeer: (id: EnvironmentId) => void;
  readonly onSelectPreferred: (choice: "local" | "peer") => void;
  readonly onToggleAutoFailover: (next: boolean) => void;
  readonly onToggleAutoFailback: (next: boolean) => void;
  readonly onToggleGitAutoPush: (next: boolean) => void;
  readonly onPair: () => void;
  readonly onOpenConnections: () => void;
}) {
  const gt = useGT();
  const selectedCandidate = props.eligibleCandidates.find(
    (candidate) => candidate.environmentId === props.effectivePeerId,
  );
  const peerLabel = selectedCandidate?.label ?? gt`Paired machine`;

  return (
    <div className="flex flex-col gap-3">
      <div className="rounded-md bg-warning/10 px-2.5 py-2 text-warning-foreground">
        {props.status.enabled
          ? gt`File sync is active, but automatic failover is not configured yet. Choose a preferred primary below to enable bidirectional failover.`
          : gt`Automatic bot sync and failover are currently off. Pair with a trusted full-access machine so your bot keeps running if this machine goes offline.`}
      </div>

      {!props.canConfigurePair ? (
        <p className="text-muted-foreground">
          {gt`You need access-management permission on this machine to pair bot failover.`}
        </p>
      ) : props.loadingCandidates ? (
        <div className="flex items-center gap-2 py-2 text-muted-foreground">
          <Spinner />
          <span>{gt`Checking linked machines…`}</span>
        </div>
      ) : props.eligibleCandidates.length === 0 ? (
        <div className="flex flex-col gap-2">
          <p className="text-muted-foreground">
            {gt`No eligible full-access peer link found. Link another machine with full-access first.`}
          </p>
          {(props.candidates ?? []).length > 0 ? (
            <div className="flex flex-col gap-1 rounded-md border border-border/60 p-2">
              {(props.candidates ?? []).map((candidate) => (
                <div
                  key={candidate.environmentId}
                  className="flex items-center justify-between gap-2 text-muted-foreground"
                >
                  <span className="truncate font-medium text-foreground">{candidate.label}</span>
                  <span className="shrink-0">{candidate.ineligibleReason}</span>
                </div>
              ))}
            </div>
          ) : null}
          <Button size="sm" variant="outline" onClick={props.onOpenConnections}>
            <SettingsIcon aria-hidden />
            {gt`Open Connections settings`}
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <div className="font-medium text-muted-foreground">{gt`Pair with machine`}</div>
            <div className="flex flex-wrap gap-1.5">
              {props.eligibleCandidates.map((candidate) => (
                <Button
                  key={candidate.environmentId}
                  size="xs"
                  variant={
                    candidate.environmentId === props.effectivePeerId ? "default" : "outline"
                  }
                  onClick={() => props.onSelectPeer(candidate.environmentId)}
                >
                  <Link2Icon aria-hidden />
                  {candidate.label}
                </Button>
              ))}
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="font-medium text-muted-foreground">{gt`Preferred primary`}</div>
            <div className="flex gap-1.5">
              <Button
                size="xs"
                variant={props.preferredPrimaryChoice === "local" ? "default" : "outline"}
                onClick={() => props.onSelectPreferred("local")}
              >
                {props.localLabel}
              </Button>
              <Button
                size="xs"
                variant={props.preferredPrimaryChoice === "peer" ? "default" : "outline"}
                onClick={() => props.onSelectPreferred("peer")}
              >
                {peerLabel}
              </Button>
            </div>
          </div>

          <Separator />

          <div className="flex flex-col gap-2">
            <label className="flex items-center justify-between gap-2">
              <span>{gt`Automatic failover (120s timeout)`}</span>
              <Switch
                size="sm"
                checked={props.autoFailover}
                onCheckedChange={props.onToggleAutoFailover}
              />
            </label>
            <label className="flex items-center justify-between gap-2">
              <span>{gt`Auto-return to preferred primary`}</span>
              <Switch
                size="sm"
                checked={props.autoFailback}
                onCheckedChange={props.onToggleAutoFailback}
              />
            </label>
            <label className="flex items-center justify-between gap-2">
              <span>{gt`Periodic git push of bot repo`}</span>
              <Switch
                size="sm"
                checked={props.gitAutoPush}
                onCheckedChange={props.onToggleGitAutoPush}
              />
            </label>
          </div>

          <Button
            size="sm"
            disabled={props.effectivePeerId === null || props.busyAction !== null}
            onClick={props.onPair}
          >
            {props.busyAction === "pair" ? <Spinner /> : <Link2Icon aria-hidden />}
            {gt`Enable sync & failover`}
          </Button>
        </div>
      )}
    </div>
  );
}

function BotSyncActivePanel(props: {
  readonly status: BotSyncStatus;
  readonly peerName: string;
  readonly primaryName: string;
  readonly syncAge: string;
  readonly heartbeatAge: string;
  readonly gitPushAge: string;
  readonly canConfigurePair: boolean;
  readonly canOperate: boolean;
  readonly busyAction: string | null;
  readonly confirmUnpair: boolean;
  readonly confirmForceTakeover: boolean;
  readonly onSyncNow: () => void;
  readonly onFailover: (action: "promote-local" | "handover-to-peer", force?: boolean) => void;
  readonly onAskForceTakeover: () => void;
  readonly onCancelForceTakeover: () => void;
  readonly onAskUnpair: () => void;
  readonly onCancelUnpair: () => void;
  readonly onUnpair: () => void;
}) {
  const gt = useGT();
  const { status } = props;
  const peerStateLabel =
    status.peerConnection === "connected"
      ? gt`Connected`
      : status.peerConnection === "unreachable"
        ? gt`Unreachable`
        : gt`Unknown`;
  const roleLabel =
    status.role === "primary"
      ? status.fencing
        ? gt`Primary (fencing)`
        : gt`Primary`
      : gt`Standby`;

  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-muted-foreground">
        <span>{gt`Current primary`}</span>
        <span className="truncate text-right font-medium text-foreground">
          {props.primaryName} (#{status.epoch})
        </span>
        <span>{gt`This machine`}</span>
        <span className="text-right font-medium text-foreground">{roleLabel}</span>
        <span>{gt`Paired peer`}</span>
        <span className="truncate text-right font-medium text-foreground">
          {props.peerName} · {peerStateLabel}
        </span>
        <span>{gt`Last sync`}</span>
        <span className="text-right font-medium text-foreground">{props.syncAge}</span>
        <span>{gt`Last heartbeat`}</span>
        <span className="text-right font-medium text-foreground">{props.heartbeatAge}</span>
        <span>{gt`Schedules`}</span>
        <span className="text-right font-medium text-foreground">
          {gt`${{ schedules: status.scheduledTaskCount }} tasks · ${{ queued: status.pendingRunCount }} queued`}
        </span>
        {status.gitAutoPush ? (
          <>
            <span>{gt`Git auto-push`}</span>
            <span className="text-right font-medium text-foreground">
              {status.lastGitPushError !== null
                ? status.lastGitPushError
                : status.lastGitPushAt !== null
                  ? props.gitPushAge
                  : gt`Up to date`}
            </span>
          </>
        ) : null}
      </div>

      {status.lastSyncError !== null ? (
        <div className="rounded-md bg-destructive/10 px-2.5 py-2 text-destructive-foreground">
          {gt`Last sync error: ${{ error: status.lastSyncError }}`}
        </div>
      ) : null}

      {status.diverged ? (
        <div className="rounded-md bg-warning/10 px-2.5 py-2 text-warning-foreground">
          {gt`Both machines changed while disconnected; next sync reconciles with conflict-safe backup.`}
        </div>
      ) : null}

      <Separator />

      {props.canOperate ? (
        <div className="flex flex-col gap-2">
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="outline"
              className="flex-1"
              disabled={props.busyAction !== null}
              onClick={props.onSyncNow}
            >
              {props.busyAction === "sync" ? <Spinner /> : <RefreshCwIcon aria-hidden />}
              {gt`Sync now`}
            </Button>

            {status.role === "primary" ? (
              <Button
                size="sm"
                variant="outline"
                className="flex-1"
                disabled={props.busyAction !== null || status.peerConnection !== "connected"}
                onClick={() => props.onFailover("handover-to-peer")}
              >
                {props.busyAction === "failover" ? <Spinner /> : <ArrowRightLeftIcon aria-hidden />}
                {gt`Hand over`}
              </Button>
            ) : status.peerConnection === "connected" ? (
              <Button
                size="sm"
                variant="outline"
                className="flex-1"
                disabled={props.busyAction !== null}
                onClick={() => props.onFailover("promote-local")}
              >
                {props.busyAction === "failover" ? <Spinner /> : <ArrowRightLeftIcon aria-hidden />}
                {gt`Make primary`}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="destructive-outline"
                className="flex-1"
                disabled={props.busyAction !== null}
                onClick={props.onAskForceTakeover}
              >
                <ShieldAlertIcon aria-hidden />
                {gt`Force takeover`}
              </Button>
            )}
          </div>

          {props.confirmForceTakeover ? (
            <div className="flex flex-col gap-2 rounded-md border border-destructive/40 bg-destructive/8 p-2">
              <span className="text-destructive-foreground">
                {gt`The paired primary cannot be reached. Promote this machine now?`}
              </span>
              <div className="flex justify-end gap-1.5">
                <Button size="xs" variant="ghost" onClick={props.onCancelForceTakeover}>
                  {gt`Cancel`}
                </Button>
                <Button
                  size="xs"
                  variant="destructive"
                  disabled={props.busyAction !== null}
                  onClick={() => props.onFailover("promote-local", true)}
                >
                  {gt`Take over now`}
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {props.canConfigurePair ? (
        props.confirmUnpair ? (
          <div className="flex flex-col gap-2 rounded-md border border-border p-2">
            <span className="text-muted-foreground">
              {gt`Disconnect this pair? Your bot conversation and files are kept on both machines.`}
            </span>
            <div className="flex justify-end gap-1.5">
              <Button size="xs" variant="ghost" onClick={props.onCancelUnpair}>
                {gt`Cancel`}
              </Button>
              <Button
                size="xs"
                variant="destructive"
                disabled={props.busyAction !== null}
                onClick={props.onUnpair}
              >
                {gt`Disconnect`}
              </Button>
            </div>
          </div>
        ) : (
          <Button
            size="xs"
            variant="ghost"
            disabled={props.busyAction !== null}
            onClick={props.onAskUnpair}
          >
            <UnlinkIcon aria-hidden />
            {gt`Disconnect pair`}
          </Button>
        )
      ) : null}
    </div>
  );
}
