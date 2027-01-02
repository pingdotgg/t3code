import type * as Html from "effect/ui/html/Html";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";

import { LINUX_PATH, MACHINE_LUCIDE_ICONS } from "../../lib/machineGlyphs.ts";
import { LucideIcon } from "../../ui/index.ts";

// apps/web/src/components/EnvironmentMachineIcon.tsx: one icon and label per machine kind, for
// Sharing & access, the Environments map and its list.

export const MACHINE_KIND_LABELS = {
  server: msg("Server"),
  cloud: msg("Cloud VM"),
  linux: msg("Linux/WSL"),
  desktop: msg("Desktop"),
  laptop: msg("Laptop"),
  "mac-mini": msg("Mini PC"),
  "mac-studio": msg("Workstation"),
} satisfies Record<EnvironmentMachineKind, string>;

/** The machine kind's glyph; an `h.el` builder, so it takes `.attr("class", ...)`. */
export const MachineIcon = <M>(h: Html.H<M>, kind: EnvironmentMachineKind, size = 16) =>
  kind === "linux"
    ? h
        .el("svg")
        .attrs({
          xmlns: "http://www.w3.org/2000/svg",
          width: String(size),
          height: String(size),
          viewBox: "-2 -2 28 28",
          fill: "currentColor",
        })
        .attr("aria-hidden", "true")
        .attr("class", "pointer-events-none shrink-0")
        .children(h.el("path").attrs({ d: LINUX_PATH }))
    : LucideIcon(h, MACHINE_LUCIDE_ICONS[kind], {
        size,
        // apps/web draws its own Mac glyphs at lucide-react's 1.75 stroke.
        ...(kind === "mac-mini" || kind === "mac-studio" ? { strokeWidth: 1.75 } : {}),
      });
