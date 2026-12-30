import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { mSource, msg, part, plural, type M } from "gt-i18n";
import { ANOTHER_ADDRESS, type LinkableMachine } from "./linkRequest.ts";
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
