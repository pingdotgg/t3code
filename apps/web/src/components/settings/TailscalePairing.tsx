import {
  matchingTailscaleHost,
  tailscalePairingOrigin,
  requestTailscalePairing,
} from "@t3tools/client-runtime/mobile-pairing";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopBridge, DesktopTailscalePeers } from "@t3tools/contracts/ipc";
import { useGT } from "gt-react";
import { PlusIcon, RefreshCwIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { reachesEnvironment } from "~/connection/onboarding";
import { desktopTailscalePeersAtom } from "~/state/desktopNetworkAccess";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

interface PairingActions {
  readonly busy: boolean;
  readonly submitLabel: string;
  readonly error: string | null;
  readonly clearError: () => void;
  readonly onPair: (input: { host: string; pairingCode: string }) => Promise<void>;
}

type PairingProps = PairingActions & {
  readonly expectedEnvironmentId: EnvironmentId | null;
  readonly expectedLabel: string | undefined;
};

export function TailscalePairing(props: PairingProps) {
  const canDiscover = Boolean(window.desktopBridge?.discoverTailscalePeers);
  const peers = useEnvironmentQuery(canDiscover ? desktopTailscalePeersAtom : null);
  const reaches = useAtomCommand(reachesEnvironment, { reportFailure: false });
  return (
    <TailscalePairingForm
      {...props}
      canDiscover={canDiscover}
      peers={peers}
      repairHttps={window.desktopBridge?.repairTailscalePairing}
      check={async (input) => {
        const result = await reaches(input);
        return result._tag === "Success" && result.value;
      }}
    />
  );
}

export function TailscalePairingForm({
  expectedEnvironmentId,
  expectedLabel,
  canDiscover,
  peers,
  repairHttps,
  check,
  ...actions
}: PairingProps & {
  readonly canDiscover: boolean;
  readonly peers: {
    readonly data: DesktopTailscalePeers | null | undefined;
    readonly isPending: boolean;
    readonly refresh: () => void;
  };
  readonly repairHttps: DesktopBridge["repairTailscalePairing"];
  readonly check: (input: {
    host: string;
    environmentId: EnvironmentId | null;
  }) => Promise<boolean>;
}) {
  const gt = useGT();
  const { clearError } = actions;
  const [repairing, setRepairing] = useState(false);
  const [sshUser, setSshUser] = useState("");
  const [repairError, setRepairError] = useState<string | null>(null);
  const busy = actions.busy || repairing;
  const [address, setAddress] = useState("");
  const origin = address ? tailscalePairingOrigin(address) : null;
  const [selection, setSelection] = useState<{
    origin: string;
    status: "checking" | "verified" | "unreachable";
  } | null>(null);
  const hosts = peers.data?.hosts ?? [];
  const chooseHost = async (selectedOrigin: string | null) => {
    if (!selectedOrigin) return;
    const pending = { origin: selectedOrigin, status: "checking" } as const;
    setRepairError(null);
    setSelection(pending);
    clearError();
    const verified = await check({ host: selectedOrigin, environmentId: expectedEnvironmentId });
    setSelection((current) =>
      current === pending
        ? { origin: selectedOrigin, status: verified ? "verified" : "unreachable" }
        : current,
    );
  };
  const match = expectedEnvironmentId ? matchingTailscaleHost(hosts, expectedLabel) : null;
  const selectMatch = useEffectEvent(chooseHost);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- check the matched device against the saved identity when desktop discovery finishes
  useEffect(() => {
    if (busy || peers.isPending || selection || !match) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) void selectMatch(tailscalePairingOrigin(match));
    });
    return () => {
      cancelled = true;
    };
  }, [busy, peers.isPending, selection, match]);
  const repair = async () => {
    const run = repairHttps;
    if (!run || busy || !expectedEnvironmentId || !selection || !sshUser.trim()) return;
    setRepairing(true);
    setRepairError(null);
    try {
      const report = await run({
        host: new URL(selection.origin).hostname,
        sshUser: sshUser.trim(),
        expectedEnvironmentId,
        openPairing: false,
      });
      if (report.status === "verified") await chooseHost(selection.origin);
      else if (report.status === "update-required")
        setRepairError(gt`Update AK Code on the other computer to enable SSH repair.`);
      else if (report.status === "ssh-failed")
        setRepairError(
          gt`Check the SSH username, key and trusted host entry for the Tailscale IP.`,
        );
      else if (report.status === "other-environment" || report.status === "port-in-use")
        setRepairError(
          gt`Another service or environment owns this address. Choose a different route.`,
        );
      else
        setRepairError(
          gt`Could not verify HTTPS. Check Tailscale Serve permissions on the other computer.`,
        );
    } catch {
      setRepairError(
        gt`SSH repair failed. Check the username and run the command on the other computer.`,
      );
    }
    setRepairing(false);
  };
  const deviceLabel = gt`Choose an online device`;
  return (
    <div className="space-y-3">
      {canDiscover ? (
        <div className="flex items-center gap-2">
          {hosts.length > 0 ? (
            <Select
              value={selection ? new URL(selection.origin).hostname : null}
              onValueChange={(host) => {
                if (host && hosts.includes(host)) void chooseHost(tailscalePairingOrigin(host));
              }}
              disabled={busy || peers.isPending}
            >
              <SelectTrigger aria-label={deviceLabel} data-broadcast-private>
                <SelectValue placeholder={deviceLabel} />
              </SelectTrigger>
              <SelectPopup alignItemWithTrigger={false} data-broadcast-private>
                {hosts.map((host) => (
                  <SelectItem key={host} value={host}>
                    <span dir="ltr">{host}</span>
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : (
            <p role="status" className="flex-1 text-xs text-muted-foreground">
              {peers.isPending
                ? gt`Looking for devices…`
                : peers.data?.status === "off"
                  ? gt`Tailscale is off. Connect this computer to your tailnet, then refresh.`
                  : peers.data?.status === "running"
                    ? gt`No other online devices found on your tailnet.`
                    : gt`Could not detect Tailscale. Check that it’s installed and signed in.`}
            </p>
          )}
          <Button
            variant="outline"
            size="icon"
            aria-label={gt`Refresh`}
            disabled={busy || peers.isPending}
            onClick={() => {
              setSelection(null);
              clearError();
              peers.refresh();
            }}
          >
            <RefreshCwIcon aria-hidden />
          </Button>
        </div>
      ) : (
        <form
          className="space-y-1"
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy && selection?.status !== "checking") void chooseHost(origin);
          }}
        >
          <div className="flex items-center gap-2">
            <Input
              data-broadcast-field
              aria-label={gt`Tailscale name`}
              placeholder="computer.tailnet.ts.net"
              value={address}
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
              dir="ltr"
              onChange={(event) => {
                setAddress(event.target.value);
                setSelection(null);
                clearError();
              }}
            />
            <Button
              variant="outline"
              type="submit"
              disabled={busy || !origin || selection?.status === "checking"}
            >
              {gt`Check connection`}
            </Button>
          </div>
          {address.trim() && !origin ? (
            <p className="text-xs text-muted-foreground">
              {gt`Enter a name like computer.tailnet.ts.net or its HTTPS address.`}
            </p>
          ) : null}
        </form>
      )}
      {selection && selection.status !== "verified" ? (
        <p className="text-xs text-muted-foreground" role="status">
          {selection.status === "checking"
            ? gt`Checking the environment over HTTPS…`
            : gt`Could not verify this device. Run "akcode pair --tailscale" there, then retry. For a custom port, use Remote link.`}
        </p>
      ) : null}
      {selection?.status === "unreachable" ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void chooseHost(selection.origin)}
            >{gt`Retry`}</Button>
            {canDiscover && expectedEnvironmentId && repairHttps ? (
              <>
                <Input
                  data-broadcast-field
                  className="min-w-28 flex-1"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                  aria-label={gt`SSH username`}
                  placeholder={gt`SSH username`}
                  value={sshUser}
                  onChange={(event) => setSshUser(event.target.value)}
                />
                <Button size="sm" disabled={busy || !sshUser.trim()} onClick={() => void repair()}>
                  {repairing ? gt`Repairing…` : gt`Repair HTTPS over SSH`}
                </Button>
              </>
            ) : null}
          </div>
          {repairError ? (
            <p role="alert" className="text-xs text-destructive">
              {repairError}
            </p>
          ) : null}
        </div>
      ) : null}
      {selection?.status === "verified" ? (
        <VerifiedTailscalePairing key={selection.origin} origin={selection.origin} {...actions} />
      ) : null}
    </div>
  );
}

function VerifiedTailscalePairing({
  origin,
  busy,
  submitLabel,
  error,
  clearError,
  onPair,
}: PairingActions & { readonly origin: string }) {
  const gt = useGT();
  const [code, setCode] = useState("");
  const [status, setStatus] = useState<"idle" | "requesting" | "unavailable">("idle");
  const activeRequest = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stop the account request after closing the dialog or changing the verified host
  useEffect(
    () => () => {
      activeRequest.current?.abort();
    },
    [],
  );
  const pairWithAccount = async () => {
    if (busy || activeRequest.current) return;
    const controller = new AbortController();
    activeRequest.current = controller;
    clearError();
    setStatus("requesting");
    const pairingCode = await requestTailscalePairing(origin, controller.signal);
    if (controller.signal.aborted) return;
    activeRequest.current = null;
    if (!pairingCode) {
      setStatus("unavailable");
      return;
    }
    setStatus("idle");
    await onPair({ host: origin, pairingCode });
  };
  const disabled = busy || status === "requesting";
  const isUrl = code.includes("://");
  return (
    <>
      <div className="space-y-1">
        <p className="break-all text-sm font-medium" data-broadcast-private dir="ltr">
          {origin}
        </p>
        <p className="text-xs text-muted-foreground">
          {gt`Create a code on this device in Settings → Sharing & access or run "akcode pair --tailscale" there.`}
        </p>
      </div>
      <div className="flex items-center gap-2">
        <Input
          data-broadcast-field
          aria-label={gt`Pairing code`}
          placeholder={gt`Pairing code`}
          autoComplete="off"
          disabled={disabled}
          spellCheck={false}
          value={code}
          onChange={(event) => {
            setCode(event.target.value);
            setStatus("idle");
          }}
        />
        <Button
          disabled={disabled || !code.trim() || isUrl}
          onClick={() => void onPair({ host: origin, pairingCode: code.trim() })}
        >
          <PlusIcon aria-hidden />
          {submitLabel}
        </Button>
      </div>
      {isUrl || error ? (
        <p className="text-xs text-destructive" role="alert">
          {isUrl ? gt`Enter just the code, or paste the URL under Remote link.` : error}
        </p>
      ) : null}
      <div className="space-y-2 border-t pt-3">
        <p className="text-xs text-muted-foreground">
          {gt`Account pairing requires the same Tailscale account and a localhost-only server. Run "akcode pair --tailscale --auto-pair 1" there first.`}
        </p>
        <Button variant="outline" disabled={disabled} onClick={() => void pairWithAccount()}>
          {status === "requesting" ? gt`Pairing…` : gt`Pair with my Tailscale account`}
        </Button>
        {status === "unavailable" ? (
          <p className="text-xs text-destructive" role="alert">
            {gt`Account pairing is unavailable or has expired. Enter a fresh code above.`}
          </p>
        ) : null}
      </div>
    </>
  );
}
