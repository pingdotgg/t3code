import { LayersIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { projectIconColorClassName } from "~/projectIconColors";
import type { SidebarProfile } from "~/sidebarProfilesStore";

const initials = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function SidebarProfileIcon({ profile }: { readonly profile: SidebarProfile | null }) {
  return profile ? (
    <span
      aria-hidden
      className={cn(
        "grid size-full place-items-center rounded-full bg-current/15 text-2xs leading-none font-semibold",
        projectIconColorClassName(profile.color),
      )}
    >
      {initials.segment(profile.name).containing(0)?.segment.toLocaleUpperCase()}
    </span>
  ) : (
    <LayersIcon aria-hidden className="size-3.5" />
  );
}
