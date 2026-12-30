import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkCreateInput, PeerLinkSummary } from "@t3tools/contracts/peerLink";
import { mSource, msg, part, plural, type M } from "gt-i18n";

import { linkBatchFailureLabel, linkFailure } from "./linkBatch.ts";
import { ANOTHER_ADDRESS, linkDestination, type LinkableMachine } from "./linkRequest.ts";
import type { PeerLinkHealth } from "./state/peerLinks.ts";

/** What someone filled in to link a machine. The pairing code is a credential and is not kept here. */
export interface LinkDraft {
  /** An environment id, `ANOTHER_ADDRESS`, or null until picked. */
  readonly choice: string | null;
  readonly address: string;
  readonly access: AuthMcpClientAccess;
  /** The link being renewed, for a machine this app doesn't know. */
  readonly renews?: {
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly urls: ReadonlyArray<string>;
  };
}

export const EMPTY_LINK_DRAFT: LinkDraft = {
  choice: null,
  address: "",
  access: "approval-required",
};

/** The machine a link goes to. With no other machines known, only an address is left. */
export function linkFormTarget<Machine extends LinkableMachine>(
  machines: ReadonlyArray<Machine>,
  draft: Pick<LinkDraft, "choice" | "address">,
) {
  const selected = draft.choice ?? (machines.length === 0 ? ANOTHER_ADDRESS : null);
  const machine = machines.find((candidate) => candidate.environmentId === selected) ?? null;
  // A picked machine that left the list has no address here either.
  const needsAddress = selected !== null && (machine === null || machine.urls.length === 0);
  return {
    selected,
    machine,
    needsAddress,
    /** Names the target a pasted code is for, so it never goes to another machine or address. */
    key: `${selected ?? ""}\n${needsAddress ? draft.address.trim() : ""}`,
  };
}

/**
 * Why a typed address can't link `machine`, or null when it can. Naming a machine lets the server
 * move its link, which a typed address must not do.
 */
export function typedAddressProblem(
  links: ReadonlyArray<Pick<PeerLinkSummary, "environmentId" | "status" | "urls">>,
  machine: Pick<LinkableMachine, "environmentId" | "label">,
  address: string,
  resolve: M = mSource,
): string | null {
  const current = links.find(
    (link) => link.environmentId === machine.environmentId && link.status !== "expired",
  );
  return current === undefined || current.urls.includes(linkDestination(address))
    ? null
    : resolve(
        msg`${{ label: machine.label }} is already linked at another address. If it moved, forget that link first.`,
      );
}

/**
 * The link to make, or null while something is missing. A picked machine, or the one whose link is
 * being renewed at its address, is named as the one that must answer.
 */
export function linkFormInput(
  { machine, needsAddress }: Pick<ReturnType<typeof linkFormTarget>, "machine" | "needsAddress">,
  draft: Pick<LinkDraft, "address" | "access" | "renews">,
  pairingCode: string,
): PeerLinkCreateInput | null {
  const address = draft.address.trim();
  const renews = machine === null && draft.renews?.urls[0] === address ? draft.renews : null;
  const known = machine ?? renews;
  const [url, ...alternateUrls] =
    machine !== null && needsAddress ? [address] : (known?.urls ?? [address]);
  if (!url || pairingCode.trim() === "") return null;
  return {
    url,
    ...(alternateUrls.length > 0 ? { alternateUrls } : {}),
    ...(known === null
      ? {}
      : { expectedEnvironmentId: known.environmentId, expectedLabel: known.label }),
    pairingCode: pairingCode.trim(),
    access: draft.access,
  };
}

/** Why a link was not made. Only the linking environment's own message is safe to show. */
export function linkFailureMessage(failure: unknown, resolve: M = mSource): string {
  const { failure: kind, detail } = linkFailure(failure);
  return detail ?? linkBatchFailureLabel(kind, resolve);
}

/** What a link's health means for the user, in a sentence. */
export function peerLinkStatusText(health: PeerLinkHealth, resolve: M = mSource): string {
  switch (health.kind) {
    case "expired":
      return resolve(msg("Expired. Link it again with a new pairing code."));
    case "unreachable":
      return health.detail ?? resolve(msg("Not answering right now."));
    case "failing":
      return health.detail;
    case "reachable":
      return health.expiresInDays === null
        ? resolve(msg("Reachable"))
        : resolve(
            msg`${plural(
              { days: health.expiresInDays },
              {
                one: part`Expires in ${{ days: health.expiresInDays }} day. Link it again to renew.`,
                other: part`Expires in ${{ days: health.expiresInDays }} days. Link it again to renew.`,
              },
            )}`,
          );
  }
}

/** Where a machine stands beside its name in a picker, or null when it can simply be linked. */
export function linkableMachineStatus(
  machine: Pick<LinkableMachine, "linked" | "connected" | "connectOnly">,
  resolve: M = mSource,
): string | null {
  if (machine.linked) return resolve(msg("Linked"));
  if (machine.connected) return null;
  return machine.connectOnly ? "T3 Connect" : resolve(msg("Not connected"));
}

/** What to open the form with to renew `link`: the machine if this app knows it, else its address. */
export function renewLinkDraft(
  link: {
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly urls: ReadonlyArray<string>;
    readonly access: AuthMcpClientAccess;
  },
  known: boolean,
): LinkDraft {
  return known
    ? { choice: link.environmentId, address: "", access: link.access }
    : {
        choice: ANOTHER_ADDRESS,
        address: link.urls[0] ?? "",
        access: link.access,
        renews: { environmentId: link.environmentId, label: link.label, urls: link.urls },
      };
}
