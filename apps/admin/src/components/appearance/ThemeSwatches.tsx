import { APPEARANCES, type ColorsByAppearance } from "../../lib/orgTheme";

/** A few of a theme's colors, one tile for each appearance it has. */
export function ThemeSwatches({ colors }: { readonly colors: ColorsByAppearance }) {
  return (
    <span aria-hidden className="flex gap-1.5">
      {APPEARANCES.map((appearance) => {
        const palette = colors[appearance];
        return (
          palette && (
            <span
              key={appearance}
              className="flex h-10 min-w-0 flex-1 overflow-hidden rounded-md border"
              style={{ backgroundColor: palette.canvas, borderColor: palette.border }}
            >
              <span className="w-1/5 shrink-0" style={{ backgroundColor: palette.sidebar }} />
              <span className="flex flex-1 items-center justify-center gap-0.5 px-0.5">
                <span
                  className="size-3 shrink-0 rounded-full"
                  style={{ backgroundColor: palette.messageAction }}
                />
                <span
                  className="size-3 shrink-0 rounded-full border"
                  style={{ backgroundColor: palette.surface, borderColor: palette.border }}
                />
                <span
                  className="size-3 shrink-0 rounded-full"
                  style={{ backgroundColor: palette.text }}
                />
              </span>
            </span>
          )
        );
      })}
    </span>
  );
}
