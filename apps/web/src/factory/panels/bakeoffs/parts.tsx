import { T } from "gt-react";
import type { ReactNode } from "react";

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
