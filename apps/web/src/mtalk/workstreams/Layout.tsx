import type { ReactNode } from "react";
export function WorkstreamColumns({ children }: { children: ReactNode }) {
  return (
    <div className="grid min-w-0 grid-cols-1 gap-4 min-[660px]:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)]">
      {children}
    </div>
  );
}
