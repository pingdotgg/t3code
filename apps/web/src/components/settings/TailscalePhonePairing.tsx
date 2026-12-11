import {
  AuthStandardClientScopes,
  TAILSCALE_PAIRING_WINDOW_MS,
  type AuthTailscalePairingInput,
  type DesktopBridge,
  type EnvironmentId,
} from "@t3tools/contracts";
import {
  encodePhoneInvite,
  phoneVerificationCode,
  readPhoneInvite,
  MAX_PHONE_HOSTS,
  type PhoneInvite,
} from "@t3tools/shared/tailscalePhone";
import { advertisesTailscaleUrl } from "@t3tools/shared/advertisedEndpoint";
import * as Base64Url from "effect/encoding/Base64Url";
import { T, useGT } from "gt-react";
import { SmartphoneIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { updatePhonePairing } from "~/connection/tailscalePairing";
import { randomUUID } from "~/lib/utils";
import type { EnvironmentPresentation } from "~/state/environments";
import { readEnvironmentScope, readPreparedConnection } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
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
import { QRCodeSvg } from "../ui/qr-code";
import { serverTailscaleEndpoint } from "./ConnectionsSettings.logic";

interface PairingRoute {
  readonly url: string;
  readonly desktopBridge?: Pick<DesktopBridge, "getAdvertisedEndpoints">;
}
type Peer = Extract<AuthTailscalePairingInput, { action: "approve-phone" }>["peer"];
type Request = PhoneInvite["hosts"][number] & { readonly attempt: string };
interface Batch {
  readonly invite: PhoneInvite;
  readonly requests: readonly Request[];
  readonly controller: AbortController;
  readonly route: PairingRoute;
}
type Stage = "starting" | "scan" | "approving" | "approved" | "failed" | Peer;

export function TailscalePhonePairing({
  environmentId,
  route,
  saved,
}: {
  readonly environmentId: EnvironmentId;
  readonly route: PairingRoute;
  readonly saved: readonly EnvironmentPresentation[];
}) {
  const gt = useGT();
  const send = useAtomCommand(updatePhonePairing, { reportFailure: false, reportDefect: false });
  const [batch, setBatch] = useState<Batch | null>(null);
  const [stage, setStage] = useState<Stage>("starting");
  const active = useRef<Batch | null>(null);
  const suffix = new URL(route.url).hostname.split(".").slice(1).join(".");
  const hosts = [{ environmentId, url: new URL(route.url).href }];
  for (const item of saved) {
    const config = item.serverConfig;
    if (
      item.connection.phase !== "connected" ||
      !config?.environment.capabilities.tailscalePhonePairing ||
      config.tailscaleServeStatus !== "configured" ||
      // Remote hosts approve phones only from DPoP sessions; older bearer pairings would fail the batch.
      readPreparedConnection(item.environmentId)?.httpAuthorization?._tag !== "Dpop" ||
      !AuthStandardClientScopes.every((scope) => readEnvironmentScope(item.environmentId, scope))
    )
      continue;
    const endpoint = serverTailscaleEndpoint(config.directEndpoints);
    if (!endpoint) continue;
    const url = new URL(endpoint.httpBaseUrl);
    if (url.hostname.split(".").slice(1).join(".") === suffix)
      hosts.push({ environmentId: item.environmentId, url: url.href });
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- withdraw open invitations when Settings closes
  useEffect(() => () => active.current?.controller.abort(), []);
  if (!batch && hosts.length < 2) return null;

  const start = async () => {
    const requests = hosts.slice(0, MAX_PHONE_HOSTS).map((host) => ({
      ...host,
      pairId: Base64Url.encode(crypto.getRandomValues(new Uint8Array(32))),
      attempt: randomUUID(),
    }));
    const invite = {
      expires: Date.now() + TAILSCALE_PAIRING_WINDOW_MS,
      hosts: requests.map(({ url, environmentId, pairId }) => ({ url, environmentId, pairId })),
    };
    const controller = new AbortController();
    const { signal } = controller;
    const current = { requests, invite, controller, route };
    active.current = current;
    setBatch(current);
    setStage("starting");
    if (!readPhoneInvite(encodePhoneInvite(invite))) {
      setStage("failed");
      return;
    }
    const fail = () => {
      if (active.current === current && !signal.aborted) {
        setStage("failed");
        controller.abort();
      }
    };
    let timer: ReturnType<typeof setTimeout>;
    const timeout = setTimeout(fail, TAILSCALE_PAIRING_WINDOW_MS);
    const cleanup = () => {
      clearTimeout(timeout);
      clearTimeout(timer);
      if (active.current !== current) return;
      for (const { environmentId, pairId, attempt } of requests)
        void send({ environmentId, input: { action: "cancel", pairId, attempt } });
    };
    signal.addEventListener("abort", cleanup, { once: true });
    const poll = async (opening: boolean) => {
      const results = await Promise.all(
        requests.map(({ environmentId, url, pairId, attempt }) =>
          send(
            {
              environmentId,
              input: opening
                ? { action: "phone", pairId, attempt, tailscaleUrl: url }
                : { action: "phone-status", pairId, attempt },
            },
            { signal },
          ),
        ),
      );
      if (signal.aborted) return;
      const peers: Peer[] = [];
      for (const result of results) {
        if (result._tag !== "Success" || !result.value) return fail();
        if (result.value !== true) peers.push(result.value);
      }
      const peer = peers[0];
      if (peer && peers.some((p) => p.thumbprint !== peer.thumbprint || p.attempt !== peer.attempt))
        return fail();
      if (peer && peers.length === requests.length) {
        setStage(peer);
        return;
      }
      if (opening) setStage("scan");
      timer = setTimeout(() => void poll(false), 2000);
    };
    await poll(true);
  };
  const approve = async (current: Batch, peer: Peer) => {
    const { signal } = current.controller;
    setStage("approving");
    const endpoints = await current.route.desktopBridge?.getAdvertisedEndpoints().catch(() => []);
    if (signal.aborted) return;
    const valid = !endpoints || advertisesTailscaleUrl(endpoints, current.route.url);
    const results = valid
      ? await Promise.all(
          current.requests.map(({ environmentId, pairId, attempt }) =>
            send(
              { environmentId, input: { action: "approve-phone", pairId, attempt, peer } },
              { signal },
            ),
          ),
        )
      : [];
    if (signal.aborted) return;
    if (results.length && results.every((r) => r._tag === "Success" && r.value === true)) {
      // Leave the one-use grants available to this phone until the original deadline.
      active.current = null;
      current.controller.abort();
      setStage("approved");
    } else {
      current.controller.abort();
      setStage("failed");
    }
  };

  return (
    <>
      <Button size="xs" variant="outline" onClick={() => void start()}>
        <SmartphoneIcon className="size-3" />
        <T>Pair phone with all</T>
      </Button>
      <Dialog
        open={batch !== null}
        onOpenChange={(open) => {
          if (!open) {
            active.current?.controller.abort();
            active.current = null;
            setBatch(null);
          }
        }}
      >
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>Pair phone with all</T>
            </DialogTitle>
            <DialogDescription>
              {stage === "approved"
                ? gt`Approved. Check the connections on your phone.`
                : stage === "failed"
                  ? gt`Pairing stopped. Check Tailscale on each device and start again.`
                  : typeof stage === "object" || stage === "approving"
                    ? gt`Approve only if the code matches your phone. This grants standard access, including files and terminal commands, on every listed computer.`
                    : gt`On your phone, open Add environment and scan this code within 5 minutes.`}
            </DialogDescription>
          </DialogHeader>
          {batch ? (
            <DialogPanel>
              <div className="space-y-3" role="status">
                {stage === "scan" ? (
                  <QRCodeSvg
                    value={encodePhoneInvite(batch.invite)}
                    size={304}
                    marginSize={4}
                    level="M"
                    className="mx-auto h-auto max-w-full"
                  />
                ) : typeof stage === "object" ? (
                  <div className="text-center font-mono text-3xl tracking-widest">
                    {phoneVerificationCode(batch.invite, stage)}
                  </div>
                ) : null}
                <ul className="divide-y text-sm">
                  {batch.requests.map((host) => (
                    <li className="break-all py-1.5" key={host.url}>
                      {new URL(host.url).host}
                    </li>
                  ))}
                </ul>
                {hosts.length > MAX_PHONE_HOSTS ? (
                  <p className="text-xs text-muted-foreground">
                    <T>Only the first 8 computers are included. Pair other computers separately.</T>
                  </p>
                ) : null}
              </div>
            </DialogPanel>
          ) : null}
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>
              {stage === "approved" || stage === "failed" ? gt`Done` : gt`Cancel`}
            </DialogClose>
            {batch && typeof stage === "object" ? (
              <Button onClick={() => void approve(batch, stage)}>
                <T>Approve phone</T>
              </Button>
            ) : null}
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
