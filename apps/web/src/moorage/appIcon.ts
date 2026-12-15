/**
 * Moorage Next's icon, kept apart from Moorage's own dark anchor tile. The sidebar draws `APP_ICON`'s
 * mark; `scripts/moorage-next/icons.ts` draws the browser icons from it, so after changing it run
 * `node scripts/moorage-next/icons.ts`.
 */
interface AppMark {
  /** Drawn in a 24-unit square. */
  readonly paths: ReadonlyArray<string>;
  readonly paint: "stroke" | "fill";
}

interface AppIconDesign {
  readonly mark: AppMark;
  readonly tile: "rounded" | "round";
  readonly release: { readonly tile: string; readonly mark: string };
  /** The dev version: its own colours and a band that says DEV. */
  readonly dev: { readonly tile: string; readonly mark: string; readonly band: string };
}

const ANCHOR: AppMark = {
  paint: "stroke",
  paths: ["M15 5a3 3 0 1 1-6 0a3 3 0 1 1 6 0", "M12 22V8", "M5 12H2a10 10 0 0 0 20 0h-3"],
};

const SAILBOAT: AppMark = {
  paint: "fill",
  paths: [
    "M13 2.5C16.5 6 19.5 10.5 20.5 15.5H13Z",
    "M11.25 6V15.5H4.5Z",
    "M2.5 17.5H21.5L18.75 21.5H5.25Z",
  ],
};

export const APP_ICON_DESIGNS = {
  /** The anchor in new colours: blue for Moorage Next, amber for its dev version. */
  A: {
    mark: ANCHOR,
    tile: "rounded",
    release: { tile: "#2563eb", mark: "#ffffff" },
    dev: { tile: "#f59e0b", mark: "#1c1917", band: "#1c1917" },
  },
  /** A sailboat on a round tile: teal for Moorage Next, amber for its dev version. */
  B: {
    mark: SAILBOAT,
    tile: "round",
    release: { tile: "#0f857a", mark: "#ffffff" },
    dev: { tile: "#f59e0b", mark: "#1c1917", band: "#1c1917" },
  },
} as const satisfies Record<string, AppIconDesign>;

export const APP_ICON: AppIconDesign = APP_ICON_DESIGNS.B;
