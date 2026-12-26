import { AppWindowIcon } from "lucide-react";

import { cn } from "~/lib/utils";

/** T3 Code's own GitHub App. A plain icon, since a published fork can't use its logo. */
export function T3AppIcon(props: { readonly className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "grid place-items-center rounded-sm bg-muted text-muted-foreground",
        props.className,
      )}
    >
      <AppWindowIcon className="size-3/5" />
    </span>
  );
}
