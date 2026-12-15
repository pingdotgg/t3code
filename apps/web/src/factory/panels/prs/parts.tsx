import { T } from "gt-react";
import type { ReactNode } from "react";

export const ACTION =
  "-mx-2 inline-flex min-h-11 cursor-pointer items-center px-2 underline decoration-arch-gold decoration-2 underline-offset-4 hover:text-arch-gold focus-visible:outline-2 focus-visible:outline-arch-gold";

/** A fixed dark red, about 8:1 on cream. App theme tokens turn light in a dark theme, so none is used. */
export const RED = "text-arch-red";
export const RED_BORDER = "border-arch-red";

// The workflow writes every two minutes, so ten minutes is five missed writes.
const STALE_AFTER_MS = 10 * 60_000;

/** A marginal note beside a reading that is older than ten minutes. Nothing when it is fresh. */
export function Stale({ at, now }: { readonly at: number; readonly now: number }) {
  if (now - at <= STALE_AFTER_MS) return null;
  return (
    <span className={`arch-label ml-2 border border-current px-1.5 text-sm font-medium ${RED}`}>
      <T>Stale</T>
    </span>
  );
}

export function NotCollected() {
  return (
    <span className="text-arch-forest/75">
      <T>Not collected yet</T>
    </span>
  );
}

/** A small caps sub-head with a thin rule, one per entry type inside the section. */
export function SubHead({ id, children }: { readonly id: string; readonly children: ReactNode }) {
  return (
    <h3
      id={id}
      className="arch-label mt-8 border-b border-arch-forest/40 pb-1 text-base font-medium"
    >
      {children}
    </h3>
  );
}
