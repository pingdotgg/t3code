import { connectionRoutes, sshTargetKey } from "@t3tools/client-runtime/connection";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  type DesktopSshEnvironmentTarget,
  type EnvironmentId,
  type SharedSshEnvironmentSummary,
  type SshEnvironmentSummary,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { KeyRoundIcon, PlusIcon, RefreshCwIcon, ServerIcon, Trash2Icon } from "lucide-react";
import { T, Var, part, plural, useGT } from "gt-react";
import { useId, useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { connectBridgedEnvironment } from "~/connection/onboarding";
import { useEnvironments, type EnvironmentPresentation } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { sshEnvironments } from "~/state/sshEnvironments";
import { useAtomCommand } from "~/state/use-atom-command";
import { ConnectionStatusDot } from "../ConnectionStatusDot";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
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
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";

function sshStatusDotClassName(status: SshEnvironmentSummary["status"]) {
  switch (status) {
    case "connected":
      return "bg-success";
    case "unreachable":
      return "bg-destructive";
    case "idle":
      return "bg-muted-foreground/30";
  }
}

function formatSshTarget(target: DesktopSshEnvironmentTarget): string {
  const userPrefix = target.username ? `${target.username}@` : "";
  const portSuffix = target.port && target.port !== 22 ? `:${target.port}` : "";
  return `${userPrefix}${target.hostname}${portSuffix}`;
}

function AddSshHostDialog({
  environmentId,
  environmentLabel,
  open,
  onOpenChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const aliasId = useId();
  const hostnameId = useId();
  const usernameId = useId();
  const portId = useId();
  const labelId = useId();
  const passwordId = useId();
  const [alias, setAlias] = useState("");
  const [hostname, setHostname] = useState("");
  const [username, setUsername] = useState("");
  const [port, setPort] = useState("");
  const [label, setLabel] = useState("");
  const [password, setPassword] = useState("");
  const [savePassword, setSavePassword] = useState(false);
  const [bridgeEnabled, setBridgeEnabled] = useState(false);
  const [discovered, setDiscovered] = useState<ReadonlyArray<DesktopSshEnvironmentTarget>>([]);
  const [discovering, setDiscovering] = useState(false);
  const [busy, setBusy] = useState(false);

  const discoverSsh = useAtomCommand(sshEnvironments.discover, { reportFailure: false });
  const addSsh = useAtomCommand(sshEnvironments.add, {
    reportFailure: false,
    reportDefect: false,
  });

  const reset = () => {
    setAlias("");
    setHostname("");
    setUsername("");
    setPort("");
    setLabel("");
    setPassword("");
    setSavePassword(false);
    setBridgeEnabled(false);
    setDiscovered([]);
  };

  const handleDiscover = async () => {
    setDiscovering(true);
    const result = await discoverSsh({ environmentId, input: {} });
    setDiscovering(false);
    if (result._tag === "Success") {
      setDiscovered(result.value.hosts);
      if (result.value.hosts.length === 0) {
        toastManager.add({
          type: "info",
          title: gt`No SSH config hosts found`,
        });
      }
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not scan SSH config`,
        description: String(squashAtomCommandFailure(result)),
      });
    }
  };

  const applyDiscovered = (target: DesktopSshEnvironmentTarget) => {
    setAlias(target.alias);
    setHostname(target.hostname);
    setUsername(target.username ?? "");
    setPort(target.port !== null ? String(target.port) : "");
    if (!label.trim()) setLabel(target.alias);
  };

  const handleSubmit = async () => {
    const trimmedAlias = alias.trim();
    const trimmedHost = hostname.trim() || trimmedAlias;
    if (!trimmedAlias || !trimmedHost) return;
    const parsedPort = port.trim().length > 0 ? Number(port.trim()) : null;
    if (
      parsedPort !== null &&
      (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535)
    ) {
      toastManager.add({
        type: "error",
        title: gt`Invalid SSH port`,
      });
      return;
    }
    setBusy(true);
    const result = await addSsh({
      environmentId,
      input: {
        target: {
          alias: trimmedAlias,
          hostname: trimmedHost,
          username: username.trim() || null,
          port: parsedPort,
        },
        ...(label.trim().length > 0 ? { label: label.trim() } : {}),
        bridgeEnabled,
        ...(password.length > 0 ? { password, savePassword, connectNow: true } : {}),
      },
    });
    setBusy(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Added SSH host ${{ label: result.value.label }}`,
      });
      reset();
      onOpenChange(false);
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not add SSH host`,
        description: String(squashAtomCommandFailure(result)),
      });
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && busy) return;
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {environmentLabel ? (
              <T>
                Add SSH host on <Var>{environmentLabel}</Var>
              </T>
            ) : (
              <T>Add SSH host</T>
            )}
          </DialogTitle>
          <DialogDescription>
            <T>
              Manage a remote SSH machine from this server and optionally allow your other devices
              and linked servers to reach it through this host.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">
                <T>Scan ~/.ssh/config on this host</T>
              </span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={discovering || busy}
                onClick={() => void handleDiscover()}
              >
                <RefreshCwIcon className="size-3.5" />
                {discovering ? <T>Scanning…</T> : <T>Discover hosts</T>}
              </Button>
            </div>

            {discovered.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {discovered.map((target) => (
                  <Button
                    key={`${target.alias}-${target.hostname}`}
                    type="button"
                    size="xs"
                    variant="secondary"
                    onClick={() => applyDiscovered(target)}
                  >
                    {target.alias}
                  </Button>
                ))}
              </div>
            ) : null}

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label htmlFor={aliasId} className="text-xs font-medium">
                  <T>SSH alias</T>
                </label>
                <Input
                  id={aliasId}
                  value={alias}
                  onChange={(event) => setAlias(event.target.value)}
                  placeholder="gpu-box"
                  disabled={busy}
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor={hostnameId} className="text-xs font-medium">
                  <T>Hostname</T>
                </label>
                <Input
                  id={hostnameId}
                  value={hostname}
                  onChange={(event) => setHostname(event.target.value)}
                  placeholder="10.0.0.12"
                  disabled={busy}
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label htmlFor={usernameId} className="text-xs font-medium">
                  <T>Username (optional)</T>
                </label>
                <Input
                  id={usernameId}
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                  placeholder="ubuntu"
                  disabled={busy}
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor={portId} className="text-xs font-medium">
                  <T>Port (optional)</T>
                </label>
                <Input
                  id={portId}
                  value={port}
                  onChange={(event) => setPort(event.target.value)}
                  placeholder="22"
                  inputMode="numeric"
                  disabled={busy}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor={labelId} className="text-xs font-medium">
                <T>Display name (optional)</T>
              </label>
              <Input
                id={labelId}
                value={label}
                onChange={(event) => setLabel(event.target.value)}
                placeholder={gt`Isolated build host`}
                disabled={busy}
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor={passwordId} className="text-xs font-medium">
                <T>SSH password (optional)</T>
              </label>
              <Input
                id={passwordId}
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                placeholder={gt`Leave blank to use SSH keys or agent`}
                disabled={busy}
              />
              {password.length > 0 ? (
                <label className="flex items-center gap-2 pt-1 text-xs text-muted-foreground">
                  <Checkbox
                    checked={savePassword}
                    onCheckedChange={(checked) => setSavePassword(checked === true)}
                  />
                  <T>Save password on this server for unattended reconnects</T>
                </label>
              ) : null}
            </div>

            <div className="flex items-center justify-between gap-3 rounded-lg border border-border/60 px-3 py-2.5">
              <div className="space-y-0.5">
                <p className="text-xs font-medium text-foreground">
                  <T>Allow access via this machine</T>
                </p>
                <p className="text-xs text-muted-foreground">
                  <T>Expose this SSH host to your other connected clients and linked servers.</T>
                </p>
              </div>
              <Switch checked={bridgeEnabled} onCheckedChange={setBridgeEnabled} disabled={busy} />
            </div>
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button type="button" variant="outline" disabled={busy} />}>
            <T>Cancel</T>
          </DialogClose>
          <Button
            type="button"
            disabled={busy || alias.trim().length === 0}
            onClick={() => void handleSubmit()}
          >
            {busy ? <T>Adding…</T> : <T>Add SSH host</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function SshHostedEnvironmentsSection({
  environmentId,
  environmentLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
}) {
  const gt = useGT();
  const canWrite = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const { environments: allEnvironments } = useEnvironments();
  const [addOpen, setAddOpen] = useState(false);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [importingDesktop, setImportingDesktop] = useState(false);

  const query = useEnvironmentQuery(
    canWrite ? sshEnvironments.list({ environmentId, input: {} }) : null,
  );
  const addHost = useAtomCommand(sshEnvironments.add, { reportFailure: false });
  const setBridgeEnabled = useAtomCommand(sshEnvironments.setBridgeEnabled, {
    reportFailure: false,
  });
  const connectHost = useAtomCommand(sshEnvironments.connect, { reportFailure: false });
  const disconnectHost = useAtomCommand(sshEnvironments.disconnect, { reportFailure: false });
  const removeHost = useAtomCommand(sshEnvironments.remove, { reportFailure: false });

  if (!canWrite) return null;

  const items = query.data?.environments ?? [];
  const isPrimaryLocal = allEnvironments.some(
    (env) =>
      env.environmentId === environmentId && env.entry.target._tag === "PrimaryConnectionTarget",
  );
  const existingKeys = new Set(items.map((item) => sshTargetKey(item.target)));
  const importableDesktopTargets =
    typeof window !== "undefined" && window.desktopBridge !== undefined && isPrimaryLocal
      ? allEnvironments.flatMap((env) =>
          connectionRoutes(env.entry).flatMap((route) => {
            if (
              Option.isNone(route.profile) ||
              route.profile.value._tag !== "SshConnectionProfile"
            ) {
              return [];
            }
            const target = route.profile.value.target;
            if (existingKeys.has(sshTargetKey(target))) return [];
            return [{ label: env.label, target }];
          }),
        )
      : [];

  const handleImportDesktopHosts = async () => {
    if (importableDesktopTargets.length === 0) return;
    setImportingDesktop(true);
    let imported = 0;
    let firstError: string | null = null;
    for (const candidate of importableDesktopTargets) {
      const result = await addHost({
        environmentId,
        input: {
          target: candidate.target,
          label: candidate.label,
          bridgeEnabled: false,
        },
      });
      if (result._tag === "Success") {
        imported += 1;
      } else if (!isAtomCommandInterrupted(result) && firstError === null) {
        firstError = String(squashAtomCommandFailure(result));
      }
    }
    setImportingDesktop(false);
    if (imported > 0) {
      toastManager.add({
        type: "success",
        title: gt`Imported ${plural(
          { count: imported },
          {
            one: part`${{ count: imported }} Desktop SSH host`,
            other: part`${{ count: imported }} Desktop SSH hosts`,
          },
        )}`,
      });
    } else if (firstError !== null) {
      toastManager.add({
        type: "error",
        title: gt`Could not import Desktop SSH hosts`,
        description: firstError,
      });
    }
  };

  const handleToggleShare = async (item: SshEnvironmentSummary, enabled: boolean) => {
    setPendingId(item.id);
    const result = await setBridgeEnabled({
      environmentId,
      input: { id: item.id, bridgeEnabled: enabled },
    });
    setPendingId(null);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: enabled
          ? gt`Shared ${{ label: item.label }} via this machine`
          : gt`Stopped sharing ${{ label: item.label }}`,
      });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not update SSH sharing`,
        description: String(squashAtomCommandFailure(result)),
      });
    }
  };

  const handleConnectToggle = async (item: SshEnvironmentSummary) => {
    setPendingId(item.id);
    const result =
      item.status === "connected"
        ? await disconnectHost({ environmentId, input: { id: item.id } })
        : await connectHost({ environmentId, input: { id: item.id } });
    setPendingId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title:
          item.status === "connected"
            ? gt`Could not disconnect ${{ label: item.label }}`
            : gt`Could not connect ${{ label: item.label }}`,
        description: String(squashAtomCommandFailure(result)),
      });
    }
  };

  const handleRemove = async (item: SshEnvironmentSummary) => {
    const confirmed = await requestConfirmDialog(
      gt`Remove ${{ label: item.label }}? This removes the SSH host from the server and immediately revokes any bridge peer tokens targeting it.`,
    );
    if (!confirmed) return;
    setPendingId(item.id);
    const result = await removeHost({ environmentId, input: { id: item.id } });
    setPendingId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not remove SSH host`,
        description: String(squashAtomCommandFailure(result)),
      });
    }
  };

  return (
    <>
      <SettingsSection
        id={`ssh-hosts-${environmentId}`}
        title={
          environmentLabel ? (
            <T>
              Hosted SSH environments on <Var>{environmentLabel}</Var>
            </T>
          ) : (
            <T>Hosted SSH environments</T>
          )
        }
        description={
          <T>
            SSH machines managed by this server. Turning on sharing allows your other devices and
            linked servers to reach isolated SSH machines through this host.
          </T>
        }
        icon={<ServerIcon className="size-4" aria-hidden />}
        headerAction={
          <div className="flex items-center gap-1.5">
            {importableDesktopTargets.length > 0 ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={importingDesktop}
                onClick={() => void handleImportDesktopHosts()}
              >
                {importingDesktop ? <T>Importing…</T> : <T>Import from Desktop</T>}
              </Button>
            ) : null}
            <Button type="button" size="xs" variant="outline" onClick={() => setAddOpen(true)}>
              <PlusIcon className="size-3.5" />
              <T>Add SSH host</T>
            </Button>
          </div>
        }
      >
        {items.length === 0 ? (
          <SettingsRow
            title={<T>No hosted SSH machines</T>}
            description={
              <T>
                Add an SSH host here to reach an offline or private-network machine from your other
                devices through this server.
              </T>
            }
          />
        ) : (
          items.map((item) => {
            const busy = pendingId === item.id;
            return (
              <SettingsRow
                key={item.id}
                title={
                  <span className="flex items-center gap-2">
                    <ConnectionStatusDot
                      dotClassName={sshStatusDotClassName(item.status)}
                      pingClassName={null}
                      tooltipText={
                        item.status === "connected"
                          ? gt`Connected`
                          : item.status === "unreachable"
                            ? gt`Unreachable`
                            : gt`Idle`
                      }
                    />
                    <span>{item.label}</span>
                    {item.bridgeEnabled ? (
                      <Badge variant="secondary">
                        <T>Shared</T>
                      </Badge>
                    ) : null}
                  </span>
                }
                description={
                  item.lastError
                    ? `${formatSshTarget(item.target)} · ${item.lastError}`
                    : `${item.target.alias} (${formatSshTarget(item.target)})`
                }
                control={
                  <div className="flex flex-wrap items-center gap-2">
                    <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <span>
                        <T>Allow access via this machine</T>
                      </span>
                      <Switch
                        checked={item.bridgeEnabled}
                        disabled={busy}
                        onCheckedChange={(checked) => void handleToggleShare(item, checked)}
                      />
                    </label>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void handleConnectToggle(item)}
                    >
                      {item.status === "connected" ? <T>Disconnect</T> : <T>Connect</T>}
                    </Button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost-muted"
                      disabled={busy}
                      aria-label={gt`Remove ${{ label: item.label }}`}
                      onClick={() => void handleRemove(item)}
                    >
                      <Trash2Icon className="size-3.5" />
                    </Button>
                  </div>
                }
              />
            );
          })
        )}
      </SettingsSection>
      <AddSshHostDialog
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        open={addOpen}
        onOpenChange={setAddOpen}
      />
    </>
  );
}

function SharedSshHostDiscoveryGroup({
  host,
  savedEnvironments,
}: {
  readonly host: EnvironmentPresentation;
  readonly savedEnvironments: ReadonlyArray<EnvironmentPresentation>;
}) {
  const gt = useGT();
  const canMint = useEnvironmentScope(host.environmentId, AuthAccessWriteScope);
  const query = useEnvironmentQuery(
    sshEnvironments.listShared({ environmentId: host.environmentId, input: {} }),
  );
  const connectBridged = useAtomCommand(connectBridgedEnvironment, {
    reportFailure: false,
    reportDefect: false,
  });
  const [connectingBridgeId, setConnectingBridgeId] = useState<string | null>(null);
  const [manualTarget, setManualTarget] = useState<SharedSshEnvironmentSummary | null>(null);
  const [manualCode, setManualCode] = useState("");
  const manualCodeId = useId();

  const items = (query.data?.environments ?? []).filter((item) => {
    // Hide if this client already saved a bridged route for this exact (viaHost, bridgeId).
    const alreadySavedViaHost = savedEnvironments.some((saved) =>
      connectionRoutes(saved.entry).some(
        (route) =>
          Option.isSome(route.profile) &&
          route.profile.value._tag === "BridgedConnectionProfile" &&
          route.profile.value.viaEnvironmentId === host.environmentId &&
          route.profile.value.bridgeId === item.bridgeId,
      ),
    );
    return !alreadySavedViaHost;
  });

  if (items.length === 0) return null;

  const handleConnect = async (item: SharedSshEnvironmentSummary, pairingCode?: string) => {
    setConnectingBridgeId(item.bridgeId);
    const result = await connectBridged({
      viaEnvironmentId: host.environmentId,
      viaLabel: host.label,
      bridgeId: item.bridgeId,
      ...(item.environmentId !== null ? { expectedEnvironmentId: item.environmentId } : {}),
      label: item.label,
      ...(pairingCode !== undefined ? { pairingCode } : {}),
    });
    setConnectingBridgeId(null);
    if (result._tag === "Success") {
      setManualTarget(null);
      setManualCode("");
      toastManager.add({
        type: "success",
        title: gt`Connected to ${{ label: item.label }} via ${{ host: host.label }}`,
      });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not connect to ${{ label: item.label }}`,
        description: String(squashAtomCommandFailure(result)),
      });
    }
  };

  return (
    <>
      <div className="bg-muted/20 px-3 py-1.5 text-xs font-medium text-muted-foreground sm:px-4">
        <T>
          Available via <Var>{host.label}</Var>
        </T>
      </div>
      {items.map((item) => {
        const busy = connectingBridgeId === item.bridgeId;
        return (
          <SettingsRow
            key={`${host.environmentId}:${item.bridgeId}`}
            title={
              <span className="flex items-center gap-2">
                <ConnectionStatusDot
                  dotClassName={sshStatusDotClassName(item.status)}
                  pingClassName={null}
                  tooltipText={
                    item.status === "connected"
                      ? gt`Connected`
                      : item.status === "unreachable"
                        ? gt`Unreachable`
                        : gt`Idle`
                  }
                />
                <span>{item.label}</span>
                <Badge variant="outline">
                  <T>
                    Via <Var>{host.label}</Var> (SSH)
                  </T>
                </Badge>
              </span>
            }
            description={
              canMint ? (
                <T>Shared SSH environment reachable through this host.</T>
              ) : (
                <T>Requires a pairing code from the remote machine (`t3 pair`).</T>
              )
            }
            control={
              canMint ? (
                <Button
                  type="button"
                  size="xs"
                  disabled={busy}
                  onClick={() => void handleConnect(item)}
                >
                  {busy ? <T>Connecting…</T> : <T>Connect</T>}
                </Button>
              ) : (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={() => {
                    setManualCode("");
                    setManualTarget(item);
                  }}
                >
                  <T>Pair with code…</T>
                </Button>
              )
            }
          />
        );
      })}
      <Dialog
        open={manualTarget !== null}
        onOpenChange={(next) => {
          if (!next && connectingBridgeId !== null) return;
          if (!next) {
            setManualTarget(null);
            setManualCode("");
          }
        }}
      >
        <DialogPopup className="max-w-sm">
          <DialogHeader>
            <DialogTitle>
              <T>
                Connect to <Var>{manualTarget?.label ?? ""}</Var>
              </T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Enter a pairing code created on the remote machine (`t3 pair`) to connect through{" "}
                <Var>{host.label}</Var>.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-2">
              <label htmlFor={manualCodeId} className="text-xs font-medium">
                <T>Pairing code</T>
              </label>
              <Input
                id={manualCodeId}
                value={manualCode}
                onChange={(event) => setManualCode(event.target.value)}
                placeholder="t3p_…"
                disabled={connectingBridgeId !== null}
              />
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogClose
              render={
                <Button type="button" variant="outline" disabled={connectingBridgeId !== null} />
              }
            >
              <T>Cancel</T>
            </DialogClose>
            <Button
              type="button"
              disabled={
                connectingBridgeId !== null || manualCode.trim().length === 0 || !manualTarget
              }
              onClick={() => {
                if (manualTarget) void handleConnect(manualTarget, manualCode.trim());
              }}
            >
              {connectingBridgeId !== null ? <T>Connecting…</T> : <T>Connect</T>}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}

export function SharedSshDiscoveryRows({
  savedEnvironments,
}: {
  readonly savedEnvironments: ReadonlyArray<EnvironmentPresentation>;
}) {
  const { environments } = useEnvironments();
  const bridgeHosts = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" &&
      environment.serverConfig?.environment.capabilities.sshBridge === true,
  );
  if (bridgeHosts.length === 0) return null;
  return (
    <>
      {bridgeHosts.map((host) => (
        <SharedSshHostDiscoveryGroup
          key={host.environmentId}
          host={host}
          savedEnvironments={savedEnvironments}
        />
      ))}
    </>
  );
}

export function BridgePeerTokensSection({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const canWrite = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const query = useEnvironmentQuery(
    canWrite ? sshEnvironments.bridgePeerTokens({ environmentId, input: {} }) : null,
  );
  const revokeToken = useAtomCommand(sshEnvironments.revokeBridgePeerToken, {
    reportFailure: false,
  });
  const [revokingId, setRevokingId] = useState<string | null>(null);

  if (!canWrite) return null;
  const tokens = query.data?.tokens ?? [];
  if (tokens.length === 0) return null;

  const handleRevoke = async (id: (typeof tokens)[number]["id"], label: string) => {
    const confirmed = await requestConfirmDialog(
      gt`Revoke bridge token for ${{ label }}? The linked server will immediately lose access to this bridged SSH machine through this host.`,
    );
    if (!confirmed) return;
    setRevokingId(id);
    const result = await revokeToken({ environmentId, input: { tokenId: id } });
    setRevokingId(null);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Revoked bridge token for ${{ label }}`,
      });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not revoke bridge token`,
        description: String(squashAtomCommandFailure(result)),
      });
    }
  };

  return (
    <SettingsSection
      id="ssh-bridge-peer-tokens"
      title={<T>SSH bridge peer tokens</T>}
      description={
        <T>
          Revocable tokens issued to other T3 Code servers so their agents can reach shared SSH
          environments through this host.
        </T>
      }
      icon={<KeyRoundIcon className="size-4" aria-hidden />}
    >
      {tokens.map((token) => (
        <SettingsRow
          key={token.id}
          title={token.label}
          description={
            token.lastUsedAt !== null ? (
              <T>
                Target: <Var>{token.targetLabel}</Var> · Last used{" "}
                <Var>{DateTime.formatIso(token.lastUsedAt).slice(0, 10)}</Var>
              </T>
            ) : (
              <T>
                Target: <Var>{token.targetLabel}</Var> · Created{" "}
                <Var>{DateTime.formatIso(token.createdAt).slice(0, 10)}</Var>
              </T>
            )
          }
          control={
            <Button
              type="button"
              size="xs"
              variant="destructive-outline"
              disabled={revokingId === token.id}
              onClick={() => void handleRevoke(token.id, token.label)}
            >
              {revokingId === token.id ? <T>Revoking…</T> : <T>Revoke</T>}
            </Button>
          }
        />
      ))}
    </SettingsSection>
  );
}
