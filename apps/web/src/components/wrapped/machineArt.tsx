/* oxlint-disable shadcn/no-unknown-classes -- the story's own stylesheet is in styles.ts */

import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import {
  machineCells,
  machineShape,
  TOWER_BUTTON,
} from "@t3tools/client-runtime/state/wrapped-machine-art";

import { d } from "./stage";

export { machineAspect } from "@t3tools/client-runtime/state/wrapped-machine-art";

/** A computer whose screen lights up from the bottom, one cell for each part of `lit`. */
export function MachineArt({
  kind,
  lit,
  height,
  delay,
}: {
  readonly kind: EnvironmentMachineKind;
  /** From 0 to 1. */
  readonly lit: number;
  readonly height: number;
  readonly delay: number;
}) {
  const { width, height: tall, screen, body, button } = machineShape(kind);
  return (
    <svg
      viewBox={`0 0 ${width} ${tall}`}
      height={height}
      width={(height * width) / tall}
      aria-hidden="true"
      style={{ flex: "none", maxWidth: "100%" }}
    >
      <path d={body} fill="var(--hg-ink)" />
      <rect {...screen} rx="3" fill="var(--hg-bg)" />
      {machineCells(kind, lit).map(({ row, lit: on, ...cell }, index) =>
        on ? (
          <rect
            // oxlint-disable-next-line react/no-array-index-key -- cells are fixed places on the screen
            key={index}
            {...cell}
            rx={1.5}
            className="hz-lit"
            fill="var(--hg-accent)"
            style={d(delay + row * 60)}
          />
        ) : (
          // oxlint-disable-next-line react/no-array-index-key -- cells are fixed places on the screen
          <rect key={index} {...cell} rx={1.5} fill="var(--hg-ink)" opacity="0.16" />
        ),
      )}
      {button ? <circle {...TOWER_BUTTON} fill="var(--hg-bg)" /> : null}
    </svg>
  );
}
