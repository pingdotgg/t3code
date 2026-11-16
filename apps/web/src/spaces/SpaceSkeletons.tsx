import { useGT } from "gt-react";
import { Skeleton } from "../components/ui/skeleton";

export function SpaceDocumentSkeleton() {
  const gt = useGT();

  return (
    <div role="status" aria-label={gt`Loading document`} className="space-y-1.5">
      <Skeleton className="h-6 w-full" />
      <Skeleton className="h-6 w-5/6" />
      <Skeleton className="h-6 w-2/3" />
    </div>
  );
}

// The icon control above the title reserves a 28px row even when a page has no icon.
export function SpaceTitleSkeleton() {
  return (
    <>
      <div className="h-7" />
      <Skeleton className="h-11 w-2/3" />
    </>
  );
}

export function SpaceListSkeleton({ label }: { label: string }) {
  return (
    <div role="status" aria-label={label} className="space-y-2">
      <Skeleton className="h-6 w-full" />
      <Skeleton className="h-6 w-4/5" />
    </div>
  );
}
