import type { ReactNode } from "react";

/** What a panel says before any status document is read: what is missing and what fills it. */
export function EmptyNote({ children }: { readonly children: ReactNode }) {
  return <p className="mt-3 max-w-prose text-sm text-pretty text-arch-forest/75">{children}</p>;
}
