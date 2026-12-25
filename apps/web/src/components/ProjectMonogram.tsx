import type { ProjectIconColor } from "@t3tools/contracts/project";
import { projectIconColorClassName } from "../projectIconColors";
import { cn } from "~/lib/utils";

/** Glyphs about one em wide, twice a Latin letter in the mono font. */
const WIDE_GLYPH =
  /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}\p{Emoji_Presentation}\uFF01-\uFF60]/u;
const monogramSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function ProjectMonogram({
  text,
  color,
  className,
}: {
  readonly text: string;
  readonly color: ProjectIconColor;
  readonly className?: string | undefined;
}) {
  // Wrap the tile to avoid menu/button SVG margin trimming.
  return (
    <span
      aria-hidden="true"
      data-slot="project-monogram"
      // Chat text draws the tile from these instead of the SVG; see index.css.
      data-monogram={text}
      data-monogram-wide={WIDE_GLYPH.test(text) ? "" : undefined}
      className={cn(
        "inline-flex size-4 shrink-0 items-center justify-center",
        className,
        projectIconColorClassName(color),
      )}
    >
      <svg
        viewBox="0 0 16 16"
        className={cn(
          "size-full overflow-hidden rounded-[25%] font-mono select-none",
          projectIconColorClassName(color),
        )}
        style={{
          backgroundColor: "color-mix(in srgb, currentColor 14%, transparent)",
        }}
      >
        <text
          x="8"
          y="10.8"
          textAnchor="middle"
          fill="currentColor"
          className="font-mono"
          fontSize="8.25"
          fontWeight="700"
          textLength={Array.from(monogramSegmenter.segment(text)).length === 1 ? 6 : 12}
          lengthAdjust="spacingAndGlyphs"
          textRendering="geometricPrecision"
        >
          {text}
        </text>
      </svg>
    </span>
  );
}
