import type { ReactNode } from "react";

import { cn } from "../../lib/utils";
import { Skeleton } from "../ui/skeleton";

const FILES = ["w-28", "w-36", "w-24"];
const CODE_LINES = [
  "w-72",
  "w-24",
  "w-60",
  "w-80",
  "w-96",
  "w-104",
  "w-88",
  "w-64",
  "w-32",
  "w-76",
  "w-6",
  "w-28",
  "w-10",
];

export function WorkflowDefinitionPlaceholder({
  file,
  label,
}: {
  readonly file: string | null;
  readonly label: ReactNode;
}) {
  if (file !== null) {
    return (
      <div role="status" className="flex min-h-0 flex-1 flex-col">
        <span className="sr-only">{label}</span>
        <div aria-hidden className="min-h-0 flex-1 overflow-hidden py-2">
          {CODE_LINES.map((width, index) => (
            <div key={width} className="flex h-5 items-center">
              <span className="flex w-10 shrink-0 justify-end pe-1">
                <span className={index < 9 ? "w-2" : "w-3.5"}>
                  <Skeleton shape="pill" className="h-2.5 w-full" />
                </span>
              </span>
              <span className="min-w-0 flex-1 ps-2.5">
                <span className={cn("block max-w-full", width)}>
                  <Skeleton shape="pill" className="h-2.5 w-full" />
                </span>
              </span>
            </div>
          ))}
        </div>
      </div>
    );
  }
  return (
    <div role="status" className="flex min-h-0 flex-1 flex-col">
      <span className="sr-only">{label}</span>
      <div aria-hidden className="scrollbar-gutter-both min-h-0 flex-1 overflow-hidden">
        <div className="mx-auto w-full max-w-3xl space-y-3 p-4 sm:p-6">
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              <span className="flex h-4 items-center">
                <Skeleton shape="pill" className="h-3 w-full" />
              </span>
              <span className="flex h-4 items-center">
                <Skeleton shape="pill" className="h-3 w-2/5" />
              </span>
            </div>
            <Skeleton className="h-8 w-24 shrink-0 sm:h-7" />
          </div>
          <ul className="divide-y rounded-lg border">
            {FILES.map((width) => (
              <li key={width} className="flex items-center gap-3 px-3 py-2.5">
                <Skeleton className="size-4 shrink-0" />
                <span className="min-w-0 flex-1">
                  <span className={cn("flex h-5 items-center", width)}>
                    <Skeleton shape="pill" className="h-3.5 w-full" />
                  </span>
                  <span className="flex h-4 items-center">
                    <Skeleton shape="pill" className="h-3 w-20" />
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}
