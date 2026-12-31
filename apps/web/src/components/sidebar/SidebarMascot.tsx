import { useGT } from "gt-react";
import { useState } from "react";
import { Link, useRouter } from "@tanstack/react-router";

import { isHomeDraftOpen } from "../../homeDraft";
import { useAgentMood } from "../../state/agentMood";
import { Mascot, type MascotPose } from "../brand/Mascot";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { agentMoodLabel, nextPlayKey } from "./sidebarMascot.logic";

// 36px, or 32px in a title bar only 40px high.
const MASCOT_SIZE_CLASS_NAME = "size-[min(2.25rem,calc(var(--workspace-topbar-height)-0.5rem))]";
const BRAND_CLASS_NAME = "flex shrink-0 items-center gap-2 text-base font-bold tracking-tight";

/** The sidebar's logo: one mascot that shows what every agent is doing, and the name. */
export function SidebarBrand() {
  const gt = useGT();
  const router = useRouter();
  const mood = useAgentMood();
  const label = agentMoodLabel(mood, gt);
  const [played, setPlayed] = useState({ mood, playKey: 0, connected: false });
  const connected = played.connected || mood.asleepReason !== "disconnected";
  if (played.mood !== mood || played.connected !== connected) {
    setPlayed({ mood, playKey: nextPlayKey(played.playKey, played.mood, mood), connected });
  }
  return (
    <SharedTooltipTrigger
      render={
        <Link
          aria-label={gt`Dum-E home, ${{ status: label }}`}
          className={`${BRAND_CLASS_NAME} rounded-md text-foreground outline-ring focus-visible:outline-2 focus-visible:-outline-offset-2 md:ml-[var(--workspace-titlebar-content-left)]`}
          onClick={(event) => {
            // Modified clicks open another tab or window.
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            // Home would replace itself with this same draft, leaving a duplicate Back stop.
            if (isHomeDraftOpen(router)) event.preventDefault();
          }}
          to="/"
        />
      }
      label={label}
      side="bottom"
    >
      {/* A new key, so the first state after connecting appears at rest instead of playing. */}
      <Mascot
        key={connected ? "connected" : "connecting"}
        pose={mood.mood satisfies MascotPose}
        playKey={played.playKey}
        className={MASCOT_SIZE_CLASS_NAME}
      />
      {"Dum-E"}
    </SharedTooltipTrigger>
  );
}

/** The brand's size without its state, for measuring. */
export function SidebarBrandPlaceholder() {
  return (
    <span className={BRAND_CLASS_NAME}>
      <span className={MASCOT_SIZE_CLASS_NAME} />
      {"Dum-E"}
    </span>
  );
}
