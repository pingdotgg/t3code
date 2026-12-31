import "./mascot.css";

import { useState } from "react";

import { cn } from "~/lib/utils";
import {
  BRAND_YOLK,
  CAP_LEFT_PATH,
  CAP_PATH,
  CAP_RIGHT_PATH,
  D_BODY_PATH,
  QUESTION_MARK_PATH,
} from "./brandPaths";

export type MascotPose =
  | "ready"
  | "working"
  | "needs-you"
  | "failed"
  | "done"
  | "asleep"
  | "confused";

/**
 * Dum-E, drawn as one SVG whose parts CSS moves between poses. A pose plays once and then rests.
 * Decorative: whatever shows it also says the state in words.
 */
export function Mascot({
  pose,
  playKey,
  playOnMount = false,
  tile = "auto",
  className,
}: {
  readonly pose: MascotPose;
  /** Changing it replays the current pose's one-time movement. */
  readonly playKey?: string | number;
  /** Plays the first pose too. Without it, the mascot appears already at rest. */
  readonly playOnMount?: boolean;
  /** "auto" adds the Pine tile in light mode only. */
  readonly tile?: "auto" | "always" | "none";
  readonly className?: string;
}) {
  const [played, setPlayed] = useState({ pose, playKey, count: playOnMount ? 1 : 0 });
  if (played.pose !== pose || played.playKey !== playKey) {
    setPlayed({ pose, playKey, count: played.count + 1 });
  }
  return (
    <svg
      aria-hidden="true"
      data-slot="mascot"
      className={cn("overflow-visible", className)}
      data-pose={pose}
      data-tile={tile}
      // Two names for the same movement: switching between them restarts it.
      data-play={played.count === 0 ? undefined : played.count % 2 === 0 ? "even" : "odd"}
      viewBox="-34 -22 228 228"
      xmlns="http://www.w3.org/2000/svg"
    >
      <rect data-mascot-part="tile" x="-34" y="-22" width="228" height="228" rx="50" />
      <g data-mascot-part="figure">
        <g data-mascot-part="shift">
          <g data-mascot-part="hop">
            <path data-mascot-part="body" d={D_BODY_PATH} />
            <rect data-mascot-part="eye" />
            <g transform="translate(54 120)">
              <g data-mascot-part="cap" fill={BRAND_YOLK} stroke={BRAND_YOLK} strokeWidth=".8">
                <g transform="translate(0 -66)">
                  <g data-mascot-part="cap-size">
                    <path data-mascot-part="cap-left" d={CAP_LEFT_PATH} />
                    <path data-mascot-part="cap-right" d={CAP_RIGHT_PATH} />
                  </g>
                </g>
              </g>
            </g>
          </g>
        </g>
        <path data-mascot-part="dropped-cap" fill={BRAND_YOLK} d={CAP_PATH} />
        <g data-mascot-part="questions">
          <path
            fill="var(--mascot-body)"
            transform="translate(138 96) scale(1.1)"
            d={QUESTION_MARK_PATH}
          />
          <path transform="translate(164 62) scale(0.8)" d={QUESTION_MARK_PATH} />
          <path transform="translate(-28 60) scale(0.9)" d={QUESTION_MARK_PATH} />
        </g>
      </g>
    </svg>
  );
}
