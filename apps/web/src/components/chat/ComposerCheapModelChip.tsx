import { useGT } from "gt-react";

import { cn } from "~/lib/utils";

export function ComposerCheapModelChip({
  name,
  size,
  onSelect,
}: {
  name: string;
  size: "sm" | "xs";
  onSelect: () => void;
}) {
  const gt = useGT();
  return (
    <button
      type="button"
      data-composer-cheap-model-chip
      onClick={onSelect}
      className={cn(
        "inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground",
        size === "xs" ? "text-xs" : "text-sm",
      )}
    >
      {gt`Try ${{ name }}`}
    </button>
  );
}
