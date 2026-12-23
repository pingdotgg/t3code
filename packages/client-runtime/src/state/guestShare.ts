import {
  guestShareIsFull,
  managedCapabilityDenial,
  type GuestShareCreateInput,
  type GuestShareCreateResult,
  type OrchestrationV2AppThread,
  type ServerConfig,
  type ThreadId,
  type ThreadGuestShare,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { msg, part, plural } from "gt-i18n";

export const PENDING_GUEST_MESSAGES_NOTICE = msg(
  "Send or dismiss pending guest messages in the thread before creating a new link.",
);

export type GuestShareCreateState =
  | { readonly status: "idle" }
  | { readonly status: "creating" }
  | ({ readonly status: "created" } & GuestShareCreateResult)
  | { readonly status: "failed"; readonly message: string };

export function visibleGuestLink(
  state: GuestShareCreateState,
  thread: OrchestrationV2AppThread | undefined,
  options: { readonly deleted: boolean; readonly expired: boolean; readonly sequence: number },
): GuestShareCreateResult | null {
  if (state.status !== "created" || options.deleted || options.expired) return null;
  const share = thread?.guestShare;
  if (share?.id === state.share.id) {
    return guestShareIsFull(share) ? null : { url: state.url, share };
  }
  // Only older servers need the timestamp fallback. Creation and revocation can share a millisecond.
  const pending =
    state.sequence === undefined
      ? !thread || DateTime.toEpochMillis(thread.updatedAt) < Date.parse(state.share.createdAt)
      : options.sequence < state.sequence;
  return pending ? state : null;
}

export function guestShareCreateInput(
  threadId: ThreadId,
  limit?: { readonly text: string; readonly unlimited: boolean },
): GuestShareCreateInput | null {
  if (limit === undefined) return { threadId };
  if (limit.unlimited) return { threadId, maxGuests: null };
  const count = Number(limit.text);
  if (!/^\d+$/.test(limit.text) || !Number.isSafeInteger(count) || count < 1) return null;
  return count === 1 ? { threadId } : { threadId, maxGuests: count };
}

export function guestShareStatusMessage(share: ThreadGuestShare, expired: boolean) {
  if (expired) return msg("Guest link expired");
  if (share.guestCount === undefined) {
    return share.guestName === null
      ? msg("Guest link active")
      : msg`${{ guestName: share.guestName }} is a guest`;
  }
  const { joined, limit } = share.guestCount;
  if (limit !== null) return msg`${{ joined }} of ${{ limit }} guests joined`;
  return msg`${plural(
    { joined },
    {
      one: part`${{ joined }} guest joined`,
      other: part`${{ joined }} guests joined`,
    },
  )}`;
}

export function guestLinkReplacementMessage(share: ThreadGuestShare) {
  if (share.guestCount && guestShareIsFull(share)) {
    return msg`All ${{ count: share.guestCount.joined }} guests have joined. A new link ends their access.`;
  }
  return share.guestName !== null
    ? msg`${{ name: share.guestName }} is a guest. A new link ends their access.`
    : msg("A guest link is active. A new link ends the current one.");
}

export function guestLinkCapacityMessage(share: ThreadGuestShare) {
  if (share.guestCount === undefined)
    return msg("Send it to one person. It works once and expires in 24 hours.");
  const { limit, joined } = share.guestCount;
  if (limit === null) return msg("Anyone with the link can join within 24 hours.");
  const count = limit - joined;
  return msg`${plural(
    { count },
    {
      one: part`${{ count }} spot remaining.`,
      other: part`${{ count }} spots remaining.`,
    },
  )} The link lasts 24 hours.`;
}

/**
 * Whether an environment offers "Share with guest": the user may create links there, and its
 * Guest links beta is on (Settings > Labs). The server refuses links while the beta is off.
 * Guests arrive through T3 Connect, so a policy that turns Connect off hides sharing too.
 */
export function canShareWithGuest(
  permitted: boolean,
  config:
    | {
        readonly settings: Pick<ServerConfig["settings"], "guestSharingEnabled">;
        readonly managedPolicy?: ServerConfig["managedPolicy"];
      }
    | undefined,
) {
  return (
    permitted &&
    config?.settings.guestSharingEnabled === true &&
    managedCapabilityDenial(config.managedPolicy, "connect") === undefined
  );
}
