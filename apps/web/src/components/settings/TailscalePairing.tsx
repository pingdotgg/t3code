import {
  tailscalePairingOrigin,
  requestTailscalePairing,
} from "@t3tools/client-runtime/mobile-pairing";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { PlusIcon, RefreshCwIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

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

export function TailscalePairing({
  expectedEnvironmentId,
  ...actions
}: PairingActions & { readonly expectedEnvironmentId: EnvironmentId | null }) {
  const gt = useGT();
  const { busy, clearError } = actions;
  const canDiscover = Boolean(window.desktopBridge?.discoverTailscalePeers);
  const peers = useEnvironmentQuery(canDiscover ? desktopTailscalePeersAtom : null);
  const reaches = useAtomCommand(reachesEnvironment, { reportFailure: false });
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
    setSelection(pending);
    clearError();
    const result = await reaches({ host: selectedOrigin, environmentId: expectedEnvironmentId });
    const verified = result._tag === "Success" && result.value;
    setSelection((current) =>
      current === pending
        ? { origin: selectedOrigin, status: verified ? "verified" : "unreachable" }
        : current,
    );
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
            ? gt`Checking for T3 Code…`
            : gt`Could not reach this T3 Code environment. Check Tailscale HTTPS or use Remote link for a custom port.`}
        </p>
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
          {gt`Both computers must be signed in to the same Tailscale account.`}
        </p>
      </div>
      <Button className="w-full" disabled={disabled} onClick={() => void pairWithAccount()}>
        {status === "requesting" ? gt`Pairing…` : gt`Pair with my Tailscale account`}
      </Button>
      {status === "unavailable" ? (
        <p className="text-xs text-destructive" role="alert">
          {gt`Account pairing failed. Check the account on both computers or enter a pairing code.`}
        </p>
      ) : null}
      <div className="border-t pt-3">
        <p className="text-xs text-muted-foreground">
          {gt`On the selected computer, create a pairing code in Settings → Sharing & access.`}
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
          variant="outline"
          disabled={disabled || !code.trim() || isUrl}
          onClick={() => void onPair({ host: origin, pairingCode: code })}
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
    </>
  );
}
