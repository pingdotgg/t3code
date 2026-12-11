import { connectionRoutes, routeHttpBaseUrl } from "@t3tools/client-runtime/connection";
import {
  AuthStandardClientScopes,
  type DesktopBridge,
  type DesktopTailscaleDiscovery,
  type DesktopTailscalePeer,
  type EnvironmentId,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import * as Predicate from "effect/Predicate";
import { T, useGT, Var } from "gt-react";
import { CheckIcon, MonitorIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { pairTailscaleDesktop } from "~/connection/tailscalePairing";
import { type EnvironmentPresentation } from "~/state/environments";
import { readEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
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

type Scan = "searching" | "failed" | DesktopTailscaleDiscovery;
type Progress = "waiting" | "connected" | "failed" | "storage";

export function TailscaleDesktops({
  environmentId,
  bridge,
  saved,
  compact = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly bridge: Pick<DesktopBridge, "discoverTailscalePeers">;
  readonly saved: ReadonlyArray<EnvironmentPresentation>;
  readonly compact?: boolean;
}) {
  const gt = useGT();
  const pair = useAtomCommand(pairTailscaleDesktop, { reportFailure: false, reportDefect: false });
  const submitting = useRef(false);
  const active = useRef<AbortController | null>(null);
  const [scan, setScan] = useState<Scan | null>(null);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [progress, setProgress] = useState<ReadonlyMap<string, Progress>>(new Map());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- leaving Settings withdraws pending invitations on the host
  useEffect(() => () => active.current?.abort(), []);

  const close = () => {
    active.current?.abort();
    active.current = null;
    submitting.current = false;
    setScan(null);
  };
  const discover = async () => {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setScan("searching");
    setProgress(new Map());
    const result = await bridge.discoverTailscalePeers().catch(() => null);
    if (controller.signal.aborted) return;
    if (result?.self.environmentId !== environmentId) {
      setScan("failed");
      return;
    }
    const peers = result.peers.filter(
      (peer) =>
        result.peers.filter((other) => other.environmentId === peer.environmentId).length === 1,
    );
    // Never preselect a long list that requires scrolling to review.
    const suggested =
      peers.length > 4
        ? []
        : peers.filter((peer) => !saved.some((item) => item.environmentId === peer.environmentId));
    setChosen(new Set(suggested.map((peer) => peer.url)));
    setScan({ ...result, peers });
  };

  const found = typeof scan === "object" ? scan : null;
  const peers = found?.peers ?? [];
  const waiting = [...progress.values()].includes("waiting");
  const selected = peers.filter(
    (peer) => chosen.has(peer.url) && progress.get(peer.url) !== "connected",
  );
  const complete =
    progress.size > 0 && [...progress.values()].every((state) => state === "connected");
  const connect = async () => {
    if (!found || !active.current || submitting.current || waiting) return;
    if (!AuthStandardClientScopes.every((scope) => readEnvironmentScope(environmentId, scope))) {
      setScan("failed");
      return;
    }
    submitting.current = true;
    const { self } = found;
    const signal = active.current.signal;
    setProgress((current) => {
      const next = new Map(current);
      for (const peer of selected) next.set(peer.url, "waiting");
      return next;
    });
    await Promise.all(
      selected.map(async (peer) => {
        const result = await pair({ environmentId, input: { self, peer, bridge } }, { signal });
        if (!signal.aborted) {
          const status =
            result._tag === "Success"
              ? "connected"
              : Predicate.isTagged(squashAtomCommandFailure(result), "ConnectionPersistenceError")
                ? "storage"
                : "failed";
          setProgress((current) => new Map(current).set(peer.url, status));
        }
      }),
    );
    if (!signal.aborted) submitting.current = false;
  };

  const row = (peer: DesktopTailscalePeer) => {
    const state = progress.get(peer.url);
    const existing = saved.find((item) => item.environmentId === peer.environmentId);
    const sameAddress =
      existing &&
      connectionRoutes(existing.entry).some(
        (route) => routeHttpBaseUrl(route)?.replace(/\/+$/u, "") === new URL(peer.url).origin,
      );
    const disabled = waiting || state === "connected" || (existing !== undefined && !sameAddress);
    return (
      <li key={peer.url}>
        <label className="flex min-h-11 items-center gap-3 px-3 py-2">
          {state === "connected" ? (
            <CheckIcon className="size-4 text-success" />
          ) : (
            <Checkbox
              checked={chosen.has(peer.url)}
              disabled={disabled}
              onCheckedChange={(checked) =>
                setChosen((current) => {
                  const next = new Set(current);
                  if (checked) next.add(peer.url);
                  else next.delete(peer.url);
                  return next;
                })
              }
            />
          )}
          <span className="min-w-0 flex-1 break-all text-sm font-medium">
            {new URL(peer.url).host}
          </span>
          <span
            className={
              state === "failed" || state === "storage"
                ? "text-xs text-destructive"
                : "text-xs text-muted-foreground"
            }
          >
            {state === "connected"
              ? gt`Paired`
              : state === "waiting"
                ? gt`Waiting for approval`
                : state === "failed" || state === "storage"
                  ? gt`Could not pair`
                  : existing
                    ? sameAddress
                      ? gt`Pair again`
                      : gt`Already added`
                    : null}
          </span>
        </label>
      </li>
    );
  };

  return (
    <>
      <Button size="xs" variant="outline" onClick={() => void discover()}>
        <MonitorIcon className="size-3" />
        {compact ? gt`Find computers` : gt`Find on Tailscale`}
      </Button>
      <Dialog
        open={scan !== null}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              <T>Connect computers over Tailscale</T>
            </DialogTitle>
            <DialogDescription>
              {waiting && found ? (
                <T>
                  Keep this open. On each other computer, go to Sharing &amp; access → Find
                  computers. Include <Var>{new URL(found.self.url).hostname.split(".")[0]}</Var> and
                  approve within 5 minutes.
                </T>
              ) : complete ? (
                <T>
                  Open Environments to use these computers. You can revoke access under Sharing
                  &amp; access.
                </T>
              ) : (
                <T>
                  Approve on each computer. Both sides get standard access, including files and
                  terminal commands. Only select computers you trust.
                </T>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-3 text-sm">
              {scan === "searching" ? (
                <p role="status">
                  <T>Looking for T3 Code on your Tailscale devices…</T>
                </p>
              ) : scan === "failed" ? (
                <p role="alert">
                  <T>Check that Tailscale HTTPS is ready on this computer and try again.</T>
                </p>
              ) : peers.length === 0 ? (
                <p>
                  <T>
                    No other desktops found. Turn on Tailscale HTTPS in Sharing &amp; access on each
                    computer signed in as the same Tailscale user.
                  </T>
                </p>
              ) : (
                <ul
                  aria-live="polite"
                  className="max-h-64 divide-y overflow-y-auto rounded-lg border"
                >
                  {peers.map(row)}
                </ul>
              )}
              {found?.limited ? (
                <p className="text-xs text-muted-foreground">
                  <T>
                    Only the first 48 addresses were checked. Use Pair device for other computers.
                  </T>
                </p>
              ) : null}
              {[...progress.values()].includes("storage") ? (
                <p role="alert">
                  <T>
                    Could not save the connection. Unlock secure storage on this computer and try
                    again.
                  </T>
                </p>
              ) : progress.size > 0 && !waiting && !complete ? (
                <p role="alert">
                  <T>Check that both computers are online. Start pairing again on both sides.</T>
                </p>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>
              {complete ? gt`Done` : gt`Cancel`}
            </DialogClose>
            {!waiting && !complete && scan !== "searching" ? (
              <>
                <Button variant="outline" onClick={() => void discover()}>
                  <T>Search again</T>
                </Button>
                {peers.length > 0 ? (
                  <Button disabled={selected.length === 0} onClick={() => void connect()}>
                    {selected.length === peers.length && peers.length > 1
                      ? gt`Connect all`
                      : gt`Connect selected`}
                  </Button>
                ) : null}
              </>
            ) : null}
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
