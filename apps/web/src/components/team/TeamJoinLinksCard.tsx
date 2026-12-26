import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import {
  DEFAULT_TEAM_MACHINE_QUOTA,
  type TeamJoinApprovalMode,
  type TeamJoinRole,
  type TeamMachineAccessLevel,
} from "@t3tools/contracts/teamMesh";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, T, useGT, Var } from "gt-react";
import { CheckIcon, CopyIcon, Link2Icon, Trash2Icon, UserCheckIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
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
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useCompanyMachines } from "../companyHub/useCompanyRecords";

const errorToast = (title: string, description: string) =>
  toastManager.add(stackedThreadToast({ type: "error", title, description }));

/** Reusable public team join links + waiting-room approval requests. */
export function TeamJoinLinksCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const canManage = useEnvironmentScope(props.environmentId, AuthAccessWriteScope);
  const linksAtom = teamMeshEnvironment.joinLinks({
    environmentId: props.environmentId,
    input: { companyProjectId: props.projectId },
  });
  const requestsAtom = teamMeshEnvironment.joinRequests({
    environmentId: props.environmentId,
    input: { companyProjectId: props.projectId },
  });
  const linksResult = useAtomValue(linksAtom);
  const requestsResult = useAtomValue(requestsAtom);
  const refreshLinks = useAtomRefresh(linksAtom);
  const refreshRequests = useAtomRefresh(requestsAtom);
  const revokeLink = useAtomCommand(teamMeshEnvironment.revokeJoinLink, {
    label: "revoke team join link",
  });
  const resolveRequest = useAtomCommand(teamMeshEnvironment.resolveJoinRequest, {
    label: "resolve join request",
  });
  const [creating, setCreating] = useState(false);
  const gt = useGT();

  if (!canManage) return null;

  const links = (AsyncResult.getOrElse(linksResult, () => null)?.links ?? []).filter(
    (link) => link.revokedAt === null,
  );
  const pendingRequests = (
    AsyncResult.getOrElse(requestsResult, () => null)?.requests ?? []
  ).filter((req) => req.status === "pending");

  const handleRevoke = async (linkId: (typeof links)[number]["id"]) => {
    const result = await revokeLink({
      environmentId: props.environmentId,
      input: { linkId },
    });
    if (result._tag === "Failure") {
      errorToast(m(msg("Could not revoke link")), String(squashAtomCommandFailure(result)));
      return;
    }
    refreshLinks();
  };

  const handleResolve = async (
    requestId: (typeof pendingRequests)[number]["id"],
    decision: "approve" | "decline",
  ) => {
    const result = await resolveRequest({
      environmentId: props.environmentId,
      input: { requestId, decision },
    });
    if (result._tag === "Failure") {
      errorToast(m(msg("Could not update join request")), String(squashAtomCommandFailure(result)));
      return;
    }
    refreshRequests();
  };

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border/70 bg-background/60 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-sm font-medium">
            <T>Public team join links</T>
          </span>
          <span className="text-xs text-muted-foreground">
            <T>
              Share one public link so teammates can join the team, access shared machines, and
              onboard their own computers with no Tailscale account required.
            </T>
          </span>
        </div>
        <Button size="xs" variant="outline" onClick={() => setCreating(true)}>
          <Link2Icon aria-hidden />
          <T>Create join link</T>
        </Button>
      </div>

      {pendingRequests.length > 0 ? (
        <div className="flex flex-col gap-2 rounded-md border border-border/70 bg-card/70 p-2.5">
          <div className="flex items-center gap-1.5 text-xs font-medium">
            <UserCheckIcon className="size-3.5" aria-hidden />
            <T>
              Waiting for approval (<Var>{pendingRequests.length}</Var>)
            </T>
          </div>
          {pendingRequests.map((req) => (
            <div key={req.id} className="flex flex-wrap items-center gap-2 text-xs">
              <div className="min-w-0 flex-1">
                <span className="font-medium">{req.name}</span>
                {req.email ? (
                  <span className="ml-1.5 text-muted-foreground">{req.email}</span>
                ) : null}
              </div>
              <Button
                size="xs"
                variant="outline"
                onClick={() => void handleResolve(req.id, "approve")}
              >
                <CheckIcon aria-hidden />
                <T>Approve</T>
              </Button>
              <Button
                size="xs"
                variant="ghost"
                onClick={() => void handleResolve(req.id, "decline")}
              >
                <XIcon aria-hidden />
                <T>Decline</T>
              </Button>
            </div>
          ))}
        </div>
      ) : null}

      {links.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          {links.map((link) => (
            <div
              key={link.id}
              className="flex flex-wrap items-center gap-2 rounded-md border border-border/60 bg-background px-2.5 py-2 text-xs"
            >
              <span className="min-w-0 flex-1 truncate font-medium">{link.label}</span>
              <Badge variant="secondary">
                {link.approvalMode === "instant" ? <T>Instant</T> : <T>Approval</T>}
              </Badge>
              <Badge variant="outline">
                {link.defaultRole === "admin" ? (
                  <T context="role">Admin</T>
                ) : (
                  <T context="role">Member</T>
                )}
              </Badge>
              <span className="text-muted-foreground">
                {link.maxUses === null ? (
                  <T>
                    <Var>{link.useCount}</Var> joined
                  </T>
                ) : (
                  <T>
                    <Var>{link.useCount}</Var>/<Var>{link.maxUses}</Var> used
                  </T>
                )}
              </span>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Revoke join link`}
                onClick={() => void handleRevoke(link.id)}
              >
                <Trash2Icon aria-hidden />
              </Button>
            </div>
          ))}
        </div>
      ) : null}

      {creating ? (
        <CreateJoinLinkDialog
          environmentId={props.environmentId}
          projectId={props.projectId}
          onCreated={refreshLinks}
          onClose={() => {
            refreshLinks();
            setCreating(false);
          }}
        />
      ) : null}
    </div>
  );
}

function CreateJoinLinkDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly onCreated: () => void;
  readonly onClose: () => void;
}) {
  const machines = useCompanyMachines(props.environmentId, props.projectId);
  const createLink = useAtomCommand(teamMeshEnvironment.createJoinLink, {
    label: "create team join link",
  });
  const [label, setLabel] = useState("Team invite");
  const [role, setRole] = useState<TeamJoinRole>("member");
  const [approvalMode, setApprovalMode] = useState<TeamJoinApprovalMode>("instant");
  const [accessLevel, setAccessLevel] = useState<TeamMachineAccessLevel>("operate");
  const [maxConcurrent, setMaxConcurrent] = useState("3");
  const [selectedMachines, setSelectedMachines] = useState<ReadonlyArray<EnvironmentId>>(() =>
    machines.map((machine) => machine.environmentId),
  );
  const [saving, setSaving] = useState(false);
  const [created, setCreated] = useState<{
    readonly url: string;
    readonly notice?: string;
  } | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const gt = useGT();

  const toggleMachine = (envId: EnvironmentId) => {
    setSelectedMachines((current) =>
      current.includes(envId) ? current.filter((id) => id !== envId) : [...current, envId],
    );
  };

  const submit = async () => {
    if (saving) return;
    setSaving(true);
    const parsedMax = Number.parseInt(maxConcurrent, 10);
    const result = await createLink({
      environmentId: props.environmentId,
      input: {
        companyProjectId: props.projectId,
        label: label.trim() || gt`Team invite`,
        defaultRole: role,
        approvalMode,
        defaultMachineIds: [...selectedMachines],
        defaultAccessLevel: accessLevel,
        defaultQuota: {
          ...DEFAULT_TEAM_MACHINE_QUOTA,
          maxConcurrentThreads: Number.isInteger(parsedMax) && parsedMax > 0 ? parsedMax : null,
        },
      },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      errorToast(m(msg("Could not create join link")), String(squashAtomCommandFailure(result)));
      return;
    }
    setCreated({
      url: result.value.url,
      ...(result.value.publicHostNotice !== undefined
        ? { notice: result.value.publicHostNotice }
        : {}),
    });
    props.onCreated();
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
            <T>Create public team join link</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Anyone with this link can join the team and receive access to the machines you select.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {created !== null ? (
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <Input readOnly value={created.url} aria-label={gt`Team join link`} />
                <Button
                  size="icon-sm"
                  variant="outline"
                  aria-label={gt`Copy team join link`}
                  onClick={() => copyToClipboard(created.url)}
                >
                  {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
                </Button>
              </div>
              {created.notice ? (
                <p className="text-xs text-muted-foreground">{created.notice}</p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  <T>Public Tailscale link ready. Copy and share it anywhere.</T>
                </p>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="join-link-label">
                  <T>Label</T>
                </Label>
                <Input
                  id="join-link-label"
                  value={label}
                  onChange={(event) => setLabel(event.target.value)}
                />
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <Label>
                    <T>Entry</T>
                  </Label>
                  <ToggleGroup
                    className="w-full *:flex-1"
                    value={[approvalMode]}
                    onValueChange={(next) => {
                      const v = next[0];
                      if (v === "instant" || v === "approval") setApprovalMode(v);
                    }}
                  >
                    <Toggle value="instant">
                      <T>Instant</T>
                    </Toggle>
                    <Toggle value="approval">
                      <T>Approval</T>
                    </Toggle>
                  </ToggleGroup>
                </div>

                <div className="flex flex-col gap-1.5">
                  <Label>
                    <T context="role">Role</T>
                  </Label>
                  <ToggleGroup
                    className="w-full *:flex-1"
                    value={[role]}
                    onValueChange={(next) => {
                      const v = next[0];
                      if (v === "member" || v === "admin") setRole(v);
                    }}
                  >
                    <Toggle value="member">
                      <T context="role">Member</T>
                    </Toggle>
                    <Toggle value="admin">
                      <T context="role">Admin</T>
                    </Toggle>
                  </ToggleGroup>
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <Label>
                    <T>Default machine access</T>
                  </Label>
                  <ToggleGroup
                    className="w-full *:flex-1"
                    value={[accessLevel]}
                    onValueChange={(next) => {
                      const v = next[0];
                      if (v === "spectate" || v === "collaborate" || v === "operate") {
                        setAccessLevel(v);
                      }
                    }}
                  >
                    <Toggle value="spectate">
                      <T>View</T>
                    </Toggle>
                    <Toggle value="collaborate">
                      <T>Co-prompt</T>
                    </Toggle>
                    <Toggle value="operate">
                      <T>Run</T>
                    </Toggle>
                  </ToggleGroup>
                </div>

                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="join-max-concurrent">
                    <T>Max concurrent agents</T>
                  </Label>
                  <Input
                    id="join-max-concurrent"
                    type="number"
                    min={1}
                    max={50}
                    value={maxConcurrent}
                    onChange={(event) => setMaxConcurrent(event.target.value)}
                  />
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <Label>
                  <T>Machines included on join</T>
                </Label>
                <div className="flex flex-wrap gap-1.5">
                  {machines.map((machine) => {
                    const active = selectedMachines.includes(machine.environmentId);
                    return (
                      <Button
                        key={machine.environmentId}
                        size="xs"
                        variant={active ? "default" : "outline"}
                        type="button"
                        onClick={() => toggleMachine(machine.environmentId)}
                      >
                        {machine.name}
                      </Button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" />}>
            {created !== null ? <T>Done</T> : <T context="verb">Cancel</T>}
          </DialogClose>
          {created === null ? (
            <Button size="sm" disabled={saving} onClick={() => void submit()}>
              {saving ? <T>Creating…</T> : <T>Create public link</T>}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
