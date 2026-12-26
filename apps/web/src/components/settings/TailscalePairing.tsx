import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { PlusIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";

import { reachesEnvironment } from "~/connection/onboarding";
import { desktopTailscalePeersAtom } from "~/state/desktopNetworkAccess";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

export function TailscalePairing({
  expectedEnvironmentId,
  busy,
  submitLabel,
  error,
  clearError,
  onPair,
}: {
  readonly expectedEnvironmentId: EnvironmentId | null;
  readonly busy: boolean;
  readonly submitLabel: string;
  readonly error: string | null;
  readonly clearError: () => void;
  readonly onPair: (input: { host: string; pairingCode: string }) => Promise<void>;
}) {
  const gt = useGT();
  const peers = useEnvironmentQuery(desktopTailscalePeersAtom);
  const reaches = useAtomCommand(reachesEnvironment, { reportFailure: false });
  const [selection, setSelection] = useState<{
    host: string;
    status: "checking" | "verified" | "unreachable";
  } | null>(null);
  const [code, setCode] = useState("");
  const hosts = peers.data?.hosts ?? [];
  const chooseHost = async (host: string | null) => {
    if (!host || !hosts.includes(host)) return;
    const pending = { host, status: "checking" } as const;
    setSelection(pending);
    setCode("");
    clearError();
    const result = await reaches({ host: `https://${host}`, environmentId: expectedEnvironmentId });
    const verified = result._tag === "Success" && result.value;
    setSelection((current) =>
      current === pending ? { host, status: verified ? "verified" : "unreachable" } : current,
    );
  };
  const deviceLabel = gt`Choose an online device`;
  const isUrl = code.includes("://");
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        {hosts.length > 0 ? (
          <Select
            value={selection?.host ?? null}
            onValueChange={(host) => void chooseHost(host)}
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
            setCode("");
            clearError();
            peers.refresh();
          }}
        >
          <RefreshCwIcon aria-hidden />
        </Button>
      </div>
      {selection && selection.status !== "verified" ? (
        <p className="text-xs text-muted-foreground" role="status">
          {selection.status === "checking"
            ? gt`Checking for T3 Code…`
            : gt`Could not reach this T3 Code environment. Check Tailscale HTTPS or use Remote link for a custom port.`}
        </p>
      ) : null}
      {selection?.status === "verified" ? (
        <>
          <div className="space-y-1">
            <p className="break-all text-sm font-medium" data-broadcast-private dir="ltr">
              {selection.host}
            </p>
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
              disabled={busy}
              spellCheck={false}
              value={code}
              onChange={(event) => setCode(event.target.value)}
            />
            <Button
              disabled={busy || !code.trim() || isUrl}
              onClick={() => void onPair({ host: `https://${selection.host}`, pairingCode: code })}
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
      ) : null}
    </div>
  );
}
