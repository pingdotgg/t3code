import { issueStateGlyph } from "@t3tools/client-runtime/issue-state-glyph";
import type { IssueState } from "@t3tools/contracts";
import { memo } from "react";
import { Image } from "nitro-ui-renderer";
import { ImageLoader } from "nitro-ui-renderer/hybrids";

import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";
import { rasterizeSvg } from "../../ui/uikit.ts";
import { toneColor } from "../pull-requests/pullRequestPresentation.ts";
import { issueStatus } from "./issuePresentation.ts";

type Glyph = NonNullable<ReturnType<typeof issueStateGlyph>>;

/** The glyph as SVG markup, the same shapes web and apps/mobile draw. */
export function issueStateGlyphSvg(glyph: Glyph): string {
  const paint = (fill: string | null, stroke: string | null, strokeWidth: number) =>
    `fill="${fill ?? "none"}" stroke="${stroke ?? "none"}" stroke-width="${strokeWidth}"`;
  const shapes = glyph.primitives.map((primitive) =>
    primitive.tag === "circle"
      ? `<circle cx="${primitive.cx}" cy="${primitive.cy}" r="${primitive.r}" ${paint(primitive.fill, primitive.stroke, primitive.strokeWidth)}${primitive.dash === null ? "" : ` stroke-dasharray="${primitive.dash}"`}/>`
      : `<path d="${primitive.d}" ${paint(primitive.fill, primitive.stroke, primitive.strokeWidth)} stroke-linecap="round" stroke-linejoin="round"/>`,
  );
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${glyph.viewBox} ${glyph.viewBox}">${shapes.join("")}</svg>`;
}

// Nitro's Image cannot decode SVG, so each glyph is rasterized once per size and reused by rows.
const loaders = new Map<string, ImageLoader>();
const MAX_LOADERS = 64;

function glyphLoader(svg: string, pixelSize: number): ImageLoader {
  const key = `${pixelSize}:${svg}`;
  const cached = loaders.get(key);
  if (cached !== undefined) return cached;
  if (loaders.size >= MAX_LOADERS) loaders.delete(loaders.keys().next().value!);
  const loader = new ImageLoader(() => rasterizeSvg(svg, pixelSize), { allowCaching: true });
  loaders.set(key, loader);
  return loader;
}

/**
 * apps/mobile's IssueStatusIcon: Linear's per-type glyph in the state's colour where the tracker
 * has workflow types, otherwise the open or closed symbol.
 */
export const IssueStateGlyph = memo(function IssueStateGlyph(props: {
  readonly state: IssueState;
  readonly size: number;
}) {
  const theme = useTheme();
  const glyph = issueStateGlyph(props.state, theme.appearance === "dark" ? "dark" : "light");
  if (glyph === null) {
    const status = issueStatus(props.state);
    return (
      <Icon
        name={status.icon}
        size={props.size}
        color={status.tone === "muted" ? theme.iconMuted : toneColor(theme, status.tone)}
      />
    );
  }
  return (
    <Image
      image={glyphLoader(issueStateGlyphSvg(glyph), Math.ceil(props.size * 3))}
      resizeMode="contain"
      layout={{ width: props.size, height: props.size }}
    />
  );
});
