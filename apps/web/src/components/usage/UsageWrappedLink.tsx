import { Link } from "@tanstack/react-router";
import { T } from "gt-react";
import { ChevronRightIcon, GiftIcon } from "lucide-react";

import { useWrappedUnopened } from "../../state/wrappedNotice";

export function UsageWrappedLink() {
  const isUnopened = useWrappedUnopened();
  return (
    <Link
      to="/wrapped"
      hash="usage"
      className="flex items-center gap-3 rounded-lg border bg-card px-4 py-3 text-sm outline-hidden ring-ring hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset"
    >
      <GiftIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex items-center gap-1.5 font-medium text-foreground">
          <T>Wrapped 2026</T>
          {isUnopened ? <span aria-hidden className="size-2 rounded-full bg-primary" /> : null}
        </span>
        <span className="text-muted-foreground">
          <T>See your year across connected machines</T>
        </span>
      </span>
      <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
    </Link>
  );
}
