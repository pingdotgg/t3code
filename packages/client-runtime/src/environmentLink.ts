import type { ClientActivityReportInput, EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

interface EnvironmentLink {
  readonly isConstrained: () => boolean;
}

// Event handlers and background loops read the live session's link without a render.
const links = new Map<EnvironmentId, EnvironmentLink>();

export const registerEnvironmentLink = (environmentId: EnvironmentId, link: EnvironmentLink) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      links.set(environmentId, link);
    }),
    () =>
      Effect.sync(() => {
        if (links.get(environmentId) === link) links.delete(environmentId);
      }),
  );

/**
 * True while the environment answers so slowly that work nobody asked for, such as a prefetch,
 * would delay what the user did ask for. False while it is unknown.
 */
export const isEnvironmentLinkConstrained = (environmentId: EnvironmentId): boolean =>
  links.get(environmentId)?.isConstrained() ?? false;

const LEASE_MS = 45_000;
// The longest lease the server grants. It drops a client's lease when its socket closes anyway.
const CONSTRAINED_LEASE_MS = 120_000;
const CONSTRAINED_RENEW_AFTER_MS = 90_000;

/**
 * Decides which activity reports to send. On a constrained link a report that only repeats the
 * last one waits until its longer lease is about to end.
 */
export function makeActivityLeases() {
  const sent = new Map<
    EnvironmentId,
    { readonly link: EnvironmentLink | undefined; readonly content: string; readonly atMs: number }
  >();
  return (
    environmentId: EnvironmentId,
    report: Omit<ClientActivityReportInput, "ttlMs" | "observedAt">,
    nowMs: number,
  ): { readonly ttlMs: number } | null => {
    const link = links.get(environmentId);
    const constrained = link?.isConstrained() === true;
    const content = JSON.stringify(report);
    const last = sent.get(environmentId);
    if (
      constrained &&
      last?.link === link &&
      last?.content === content &&
      nowMs - last.atMs < CONSTRAINED_RENEW_AFTER_MS
    ) {
      return null;
    }
    sent.set(environmentId, { link, content, atMs: nowMs });
    return { ttlMs: constrained ? CONSTRAINED_LEASE_MS : LEASE_MS };
  };
}
