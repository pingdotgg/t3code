import type { RelayHostRequest } from "@t3tools/contracts/relay";
import { verifiedHostRequestCode } from "./managedRelayState.ts";

export interface HostRequestNoticeState {
  readonly mutedUntil: number;
  readonly review: RelayHostRequest | null;
  readonly approval: { readonly requestId: string; readonly at: number } | null;
}

export const HOST_REQUEST_MUTE_MS = 24 * 60 * 60_000;

export function hostRequestNotice(
  { mutedUntil, review, approval }: HostRequestNoticeState,
  requests: readonly RelayHostRequest[],
  now: number,
) {
  const pending = requests.filter(
    (item) =>
      item.status === "pending" &&
      item.requestId !== approval?.requestId &&
      Date.parse(item.expiresAt) > now,
  );
  if (
    review &&
    pending.some(
      (item) =>
        item.requestId === review.requestId &&
        item.hostKeyThumbprint === review.hostKeyThumbprint &&
        item.environmentPublicKey === review.environmentPublicKey,
    )
  ) {
    return { kind: "review", request: review, code: verifiedHostRequestCode(review) } as const;
  }
  const request = pending.find((item) => Date.parse(item.createdAt) > mutedUntil);
  return now >= mutedUntil && request ? ({ kind: "toast", request } as const) : null;
}

export function hostRequestPollMs(
  { approval }: HostRequestNoticeState,
  notice: ReturnType<typeof hostRequestNotice>,
  now: number,
) {
  return notice?.kind === "review" || (approval && now - approval.at < 3 * 60_000)
    ? 10_000
    : 60_000;
}
