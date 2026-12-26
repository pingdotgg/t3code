import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";

/** A computer drawn as one ink body and a screen of cells that light up from the bottom. */
export interface MachineShape {
  readonly width: number;
  readonly height: number;
  readonly screen: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly columns: number;
  readonly rows: number;
  /** Everything but the screen, in the slide's ink. */
  readonly body: string;
  /** A tower's power button. */
  readonly button: boolean;
}

const MONITOR: MachineShape = {
  width: 260,
  height: 212,
  screen: { x: 13, y: 13, width: 234, height: 139 },
  columns: 12,
  rows: 10,
  body: "M12 0H248A12 12 0 0 1 260 12V158A12 12 0 0 1 248 170H157L162 198H184A7 7 0 0 1 184 212H76A7 7 0 0 1 76 198H98L103 170H12A12 12 0 0 1 0 158V12A12 12 0 0 1 12 0Z",
  button: false,
};
const LAPTOP: MachineShape = {
  width: 300,
  height: 186,
  screen: { x: 48, y: 12, width: 204, height: 140 },
  columns: 12,
  rows: 10,
  body: "M48 0H252A12 12 0 0 1 264 12V164H300V169A17 17 0 0 1 283 186H17A17 17 0 0 1 0 169V164H36V12A12 12 0 0 1 48 0Z",
  button: false,
};
const TOWER: MachineShape = {
  width: 138,
  height: 212,
  screen: { x: 13, y: 13, width: 112, height: 150 },
  columns: 6,
  rows: 9,
  body: "M12 0H126A12 12 0 0 1 138 12V194A12 12 0 0 1 126 206H122V212H104V206H34V212H16V206H12A12 12 0 0 1 0 194V12A12 12 0 0 1 12 0Z",
  button: true,
};

const SHAPES: Record<EnvironmentMachineKind, MachineShape> = {
  laptop: LAPTOP,
  desktop: MONITOR,
  "mac-mini": MONITOR,
  "mac-studio": MONITOR,
  server: TOWER,
  cloud: TOWER,
  linux: TOWER,
};

/** The power button's place on a tower. */
export const TOWER_BUTTON = { cx: 113, cy: 184, r: 6.5 } as const;

export const machineShape = (kind: EnvironmentMachineKind) => SHAPES[kind];

/** The widest a machine gets for its height, to share a row between several. */
export const machineAspect = (kind: EnvironmentMachineKind) =>
  SHAPES[kind].width / SHAPES[kind].height;

/**
 * A machine's screen cells, bottom row first, and whether each is lit for `lit` from 0 to 1. Any
 * spend lights a cell, and a screen is full only when all of it is.
 */
export const machineCells = (kind: EnvironmentMachineKind, lit: number) => {
  const { screen, columns, rows } = SHAPES[kind];
  const cells = columns * rows;
  const on =
    lit >= 1 ? cells : Math.min(cells - 1, Math.max(lit > 0 ? 1 : 0, Math.round(lit * cells)));
  const [w, h] = [screen.width / columns, screen.height / rows];
  return Array.from({ length: cells }, (_, index) => {
    const row = Math.floor(index / columns);
    return {
      row,
      lit: index < on,
      x: screen.x + (index % columns) * w + 1.2,
      y: screen.y + screen.height - (row + 1) * h + 1.2,
      width: w - 2.4,
      height: h - 2.4,
    };
  });
};
