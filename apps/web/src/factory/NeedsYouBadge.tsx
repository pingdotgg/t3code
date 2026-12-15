import { FactoryIcon } from "lucide-react";

import { useFactoryReading } from "./state";
import { needsYouItems } from "./panels/needs/needsYouItems";

export function NeedsYouBadge() {
  const { reading } = useFactoryReading();
  const count = reading.state === "ready" ? needsYouItems(reading.status) : null;

  return (
    <span className="relative inline-flex">
      <FactoryIcon />
      {count === null ? null : (
        <span
          aria-hidden="true"
          className="absolute -right-2 -top-2 min-w-4 rounded-full border border-arch-gold bg-arch-cream px-1 text-center text-3xs leading-4 text-arch-gold tabular-nums"
        >
          {count.count}
          {count.capped ? "+" : ""}
        </span>
      )}
    </span>
  );
}
