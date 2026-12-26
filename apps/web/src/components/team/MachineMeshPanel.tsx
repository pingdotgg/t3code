import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope, companyMemberSubject } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_TEAM_MACHINE_QUOTA,
  type TeamMachineAccessLevel,
  type TeamMeshMachineStatus,
} from "@t3tools/contracts/teamMesh";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, T, useGT, Var } from "gt-react";
import {
  CheckIcon,
  CopyIcon,
  GlobeIcon,
  PlugZapIcon,
  SlidersHorizontalIcon,
  TerminalIcon,
} from "lucide-react";
import { useState } from "react";

import { connectPairing } from "~/connection/onboarding";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { teamMeshEnvironment } from "~/state/teamMesh";
import { useAtomCommand } from "~/state/use-atom-command";
import { m } from "~/t4/messages";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Switch } from "../ui/switch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { memberFromRecord, MEMBERS_COLLECTION } from "../companyHub/companyPeople.logic";
import { useCompanyRecords } from "../companyHub/useCompanyRecords";

const errorToast = (title: string, description: string) =>
  toastManager.add(stackedThreadToast({ type: "error", title, description }));

const successToast = (title: string, description: string) =>
  toastManager.add(stackedThreadToast({ type: "success", title, description }));

/**
 * Tailscale Hub Proxy mesh status, 1-click auto-brokered machine connection, resource quota
 * policies, and self-serve machine onboarding (`t4 team join-machine`).
 */
export function MachineMeshPanel(props: {
  readonly hubEnvironmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const canManage = useEnvironmentScope(props.hubEnvironmentId, AuthAccessWriteScope);
  const meshAtom = teamMeshEnvironment.meshMachines({
    environmentId: props.hubEnvironmentId,
    input: { companyProjectId: props.projectId },
  });
  const meshResult = useAtomValue(meshAtom);
  const refreshMesh = useAtomRefresh(meshAtom);
  const connectedIds = useConnectedEnvironmentIds();
  const brokerMachine = useAtomCommand(teamMeshEnvironment.brokerMachine, {
    label: "broker machine access",
  });
  const pairMachine = useAtomCommand(connectPairing, { label: "connect proxied machine" });
  const [connectingId, setConnectingId] = useState<EnvironmentId | null>(null);
  const [policyMachine, setPolicyMachine] = useState<TeamMeshMachineStatus | null>(null);
  const [onboarding, setOnboarding] = useState(false);

  const machines = AsyncResult.getOrElse(meshResult, () => null)?.machines ?? [];

  const connectViaProxy = async (machine: TeamMeshMachineStatus) => {
    setConnectingId(machine.environmentId);
    const brokered = await brokerMachine({
      environmentId: props.hubEnvironmentId,
      input: {
        companyProjectId: props.projectId,
        environmentId: machine.environmentId,
      },
    });
    if (brokered._tag === "Failure") {
      setConnectingId(null);
      errorToast(
        m(msg("Could not connect to machine")),
        String(squashAtomCommandFailure(brokered)),
      );
      return;
    }
    const payload = brokered.value;
    if (payload.type === "unavailable") {
      setConnectingId(null);
      errorToast(m(msg("Machine unavailable")), payload.message);
      return;
    }
    const proxyOrigin = `${window.location.origin}${payload.proxyBasePath}`;
    const paired = await pairMachine({
      host: proxyOrigin,
      pairingCode: payload.credential,
      expectedEnvironmentId: payload.environmentId,
    });
    setConnectingId(null);
    if (paired._tag === "Failure") {
      errorToast(
        m(msg("Could not pair through hub proxy")),
        String(squashAtomCommandFailure(paired)),
      );
      return;
    }
    successToast(
      m(msg("Connected via Hub Proxy")),
      m(msg`You now have ${{ level: payload.accessLevel }} access to ${{ name: payload.label }}.`),
    );
  };

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border/70 bg-background/60 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex items-center gap-1.5">
            <GlobeIcon className="size-3.5 text-muted-foreground" aria-hidden />
            <span className="text-sm font-medium">
              <T>Tailscale Hub Proxy & Machine Mesh</T>
            </span>
          </div>
          <span className="text-xs text-muted-foreground">
            <T>
              Connect to private tailnet or tunneled team machines through this hub in one click,
              and control per-machine resource quotas.
            </T>
          </span>
        </div>
        <Button size="xs" variant="outline" onClick={() => setOnboarding(true)}>
          <TerminalIcon aria-hidden />
          <T>Onboard a machine</T>
        </Button>
      </div>

      {machines.length > 0 ? (
        <div className="grid gap-2 sm:grid-cols-2">
          {machines.map((machine) => {
            const isConnected = connectedIds.includes(machine.environmentId);
            const canBrokerConnect =
              !isConnected &&
              machine.transport !== "home" &&
              machine.proxyBasePath !== null &&
              machine.myAccessLevel !== "none";
            return (
              <div
                key={machine.environmentId}
                className="flex min-w-0 flex-col gap-2 rounded-md border border-border/60 bg-background px-3 py-2.5"
              >
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-sm font-medium">
                    {machine.label}
                  </span>
                  <Badge variant={machine.online ? "secondary" : "outline"}>
                    {machine.transport === "home" ? (
                      <T>Hub</T>
                    ) : machine.transport === "outbound_tunnel" ? (
                      <T>Tunneled</T>
                    ) : machine.transport === "peer_link" ? (
                      <T>Tailscale proxy</T>
                    ) : (
                      <T>Unlinked</T>
                    )}
                  </Badge>
                </div>

                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <span>
                    <T>
                      Access: <Var>{machine.myAccessLevel}</Var>
                    </T>
                  </span>
                  {machine.myQuota.maxConcurrentThreads !== null ? (
                    <span>
                      ·{" "}
                      <T>
                        Max <Var>{machine.myQuota.maxConcurrentThreads}</Var> agents
                      </T>
                    </span>
                  ) : null}
                  {machine.myQuota.allowBringOwnSubscription ? (
                    <span>
                      · <T>BYOS allowed</T>
                    </span>
                  ) : null}
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {canBrokerConnect ? (
                    <Button
                      size="xs"
                      disabled={connectingId === machine.environmentId}
                      onClick={() => void connectViaProxy(machine)}
                    >
                      <PlugZapIcon aria-hidden />
                      {connectingId === machine.environmentId ? (
                        <T>Connecting…</T>
                      ) : (
                        <T>Connect via Hub Proxy</T>
                      )}
                    </Button>
                  ) : isConnected ? (
                    <Badge variant="outline">
                      <T>Connected</T>
                    </Badge>
                  ) : null}
                  {canManage ? (
                    <Button size="xs" variant="ghost" onClick={() => setPolicyMachine(machine)}>
                      <SlidersHorizontalIcon aria-hidden />
                      <T>Access & quotas</T>
                    </Button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {policyMachine !== null ? (
        <MachineQuotaDialog
          hubEnvironmentId={props.hubEnvironmentId}
          projectId={props.projectId}
          machine={policyMachine}
          onClose={() => {
            refreshMesh();
            setPolicyMachine(null);
          }}
        />
      ) : null}

      {onboarding ? (
        <OnboardMachineDialog
          hubEnvironmentId={props.hubEnvironmentId}
          projectId={props.projectId}
          onClose={() => setOnboarding(false)}
        />
      ) : null}
    </div>
  );
}

function MachineQuotaDialog(props: {
  readonly hubEnvironmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly machine: TeamMeshMachineStatus;
  readonly onClose: () => void;
}) {
  const members = useCompanyRecords(
    props.hubEnvironmentId,
    props.projectId,
    MEMBERS_COLLECTION,
  ).map(memberFromRecord);
  const grantsResult = useAtomValue(
    teamMeshEnvironment.machineAccess({
      environmentId: props.hubEnvironmentId,
      input: {
        companyProjectId: props.projectId,
        environmentId: props.machine.environmentId,
      },
    }),
  );
  const setAccess = useAtomCommand(teamMeshEnvironment.setMachineAccess, {
    label: "save machine access policy",
  });
  const [subject, setSubject] = useState("everyone");
  const [accessLevel, setAccessLevel] = useState<TeamMachineAccessLevel>("operate");
  const [maxConcurrent, setMaxConcurrent] = useState("3");
  const [allowTerminal, setAllowTerminal] = useState(true);
  const [allowByos, setAllowByos] = useState(true);
  const [saving, setSaving] = useState(false);
  const gt = useGT();

  const grants = AsyncResult.getOrElse(grantsResult, () => null)?.grants ?? [];

  const save = async () => {
    setSaving(true);
    const parsedMax = Number.parseInt(maxConcurrent, 10);
    const result = await setAccess({
      environmentId: props.hubEnvironmentId,
      input: {
        companyProjectId: props.projectId,
        environmentId: props.machine.environmentId,
        subject,
        accessLevel,
        quota: {
          ...DEFAULT_TEAM_MACHINE_QUOTA,
          maxConcurrentThreads: Number.isInteger(parsedMax) && parsedMax > 0 ? parsedMax : null,
          allowTerminal,
          allowBringOwnSubscription: allowByos,
        },
      },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      errorToast(m(msg("Could not save policy")), String(squashAtomCommandFailure(result)));
      return;
    }
    successToast(m(msg("Machine access updated")), m(msg("Policy saved and enforced on the hub.")));
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) props.onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>
              Access & quotas for <Var>{props.machine.label}</Var>
            </T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Choose who can reach this machine through the hub proxy and how many resources they
              can use.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            {grants.length > 0 ? (
              <div className="flex flex-col gap-1.5">
                <Label>
                  <T>Active rules</T>
                </Label>
                {grants.map((grant) => (
                  <div
                    key={grant.subject}
                    className="flex items-center justify-between rounded-md border border-border/60 px-2.5 py-1.5 text-xs"
                  >
                    <span className="font-medium">{grant.subject}</span>
                    <span className="text-muted-foreground">
                      {grant.accessLevel}
                      {grant.quota.maxConcurrentThreads !== null ? (
                        <>
                          {" · "}
                          <T>
                            max <Var>{grant.quota.maxConcurrentThreads}</Var> agents
                          </T>
                        </>
                      ) : null}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}

            <div className="flex flex-col gap-1.5">
              <Label>
                <T>Applies to</T>
              </Label>
              <div className="flex flex-wrap gap-1.5">
                {[
                  { id: "everyone", label: gt`Everyone` },
                  { id: "role:member", label: gt`Members` },
                  { id: "role:admin", label: gt`Admins` },
                  ...members.map((member) => ({
                    id: companyMemberSubject(member.recordId),
                    label: member.name,
                  })),
                ].map((option) => (
                  <Button
                    key={option.id}
                    size="xs"
                    type="button"
                    variant={subject === option.id ? "default" : "outline"}
                    onClick={() => setSubject(option.id)}
                  >
                    {option.label}
                  </Button>
                ))}
              </div>
            </div>

            <div className="flex flex-col gap-1.5">
              <Label>
                <T>Access level</T>
              </Label>
              <ToggleGroup
                className="w-full *:flex-1"
                value={[accessLevel]}
                onValueChange={(next) => {
                  const v = next[0];
                  if (
                    v === "none" ||
                    v === "spectate" ||
                    v === "collaborate" ||
                    v === "operate" ||
                    v === "admin"
                  ) {
                    setAccessLevel(v);
                  }
                }}
              >
                <Toggle value="none">
                  <T>None</T>
                </Toggle>
                <Toggle value="spectate">
                  <T>View</T>
                </Toggle>
                <Toggle value="collaborate">
                  <T>Co-prompt</T>
                </Toggle>
                <Toggle value="operate">
                  <T>Run</T>
                </Toggle>
                <Toggle value="admin">
                  <T>Admin</T>
                </Toggle>
              </ToggleGroup>
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="quota-max-concurrent">
                <T>Max concurrent agents (leave blank for unlimited)</T>
              </Label>
              <Input
                id="quota-max-concurrent"
                type="number"
                min={1}
                value={maxConcurrent}
                onChange={(event) => setMaxConcurrent(event.target.value)}
              />
            </div>

            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="quota-allow-terminal">
                <T>Allow shell terminals</T>
              </Label>
              <Switch
                id="quota-allow-terminal"
                checked={allowTerminal}
                onCheckedChange={setAllowTerminal}
              />
            </div>

            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="quota-allow-byos">
                <T>Allow Bring Your Own Subscription (BYOS)</T>
              </Label>
              <Switch id="quota-allow-byos" checked={allowByos} onCheckedChange={setAllowByos} />
            </div>
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" />}>
            <T>Close</T>
          </DialogClose>
          <Button size="sm" disabled={saving} onClick={() => void save()}>
            {saving ? <T>Saving…</T> : <T>Save policy</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function OnboardMachineDialog(props: {
  readonly hubEnvironmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly onClose: () => void;
}) {
  const createToken = useAtomCommand(teamMeshEnvironment.createOnboardToken, {
    label: "create machine onboarding token",
  });
  const [label, setLabel] = useState("");
  const [shareWithTeam, setShareWithTeam] = useState(true);
  const [creating, setCreating] = useState(false);
  const [command, setCommand] = useState<string | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const gt = useGT();

  const generate = async () => {
    setCreating(true);
    const result = await createToken({
      environmentId: props.hubEnvironmentId,
      input: {
        companyProjectId: props.projectId,
        ...(label.trim() !== "" ? { label: label.trim() } : {}),
        shareWithTeam,
        defaultAccessLevel: shareWithTeam ? "operate" : "none",
      },
    });
    setCreating(false);
    if (result._tag === "Failure") {
      errorToast(
        m(msg("Could not create onboarding token")),
        String(squashAtomCommandFailure(result)),
      );
      return;
    }
    setCommand(result.value.command);
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) props.onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Onboard a machine to the team mesh</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Run this one-time command on any Mac, Linux, or Windows machine. It joins over
              Tailscale if reachable, or automatically opens a secure outbound tunnel to this hub.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {command !== null ? (
            <div className="flex items-center gap-2">
              <Input readOnly value={command} aria-label={gt`Machine onboarding command`} />
              <Button
                size="icon-sm"
                variant="outline"
                aria-label={gt`Copy command`}
                onClick={() => copyToClipboard(command)}
              >
                {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
              </Button>
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="onboard-machine-label">
                  <T>Machine name (optional)</T>
                </Label>
                <Input
                  id="onboard-machine-label"
                  placeholder={gt`GPU Workstation`}
                  value={label}
                  onChange={(event) => setLabel(event.target.value)}
                />
              </div>
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="onboard-share-team">
                  <T>Share this machine with the whole team</T>
                </Label>
                <Switch
                  id="onboard-share-team"
                  checked={shareWithTeam}
                  onCheckedChange={setShareWithTeam}
                />
              </div>
            </div>
          )}
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" />}>
            {command !== null ? <T>Done</T> : <T context="verb">Cancel</T>}
          </DialogClose>
          {command === null ? (
            <Button size="sm" disabled={creating} onClick={() => void generate()}>
              {creating ? <T>Generating…</T> : <T>Generate command</T>}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
