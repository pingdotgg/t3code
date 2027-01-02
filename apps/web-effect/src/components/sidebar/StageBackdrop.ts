import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import type * as Html from "effect/ui/html/Html";
import type { EnvironmentIdentificationMode } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

// apps/web's SidebarStageBackdrop: Dev blueprint or Nightly sky artwork behind the sidebar header.

export const StageVariant = Schema.Literals(["dev", "nightly"]);
export type StageVariant = typeof StageVariant.Type;

const NIGHTLY_SERVER_VERSION_PATTERN = /^[^-+]+-(?:nightly|preview)\.\d{8}\.\d+$/;

const hostedChannel = import.meta.env.VITE_HOSTED_APP_CHANNEL?.trim().toLowerCase();

/** apps/web's resolveServerBackedAppStageLabel, folded to the two stages that have artwork. */
export function resolveStageLabel(serverVersion: string | null): string {
  if (serverVersion !== null && NIGHTLY_SERVER_VERSION_PATTERN.test(serverVersion)) {
    return "nightly";
  }
  if (hostedChannel === "nightly" || hostedChannel === "latest") return hostedChannel;
  return import.meta.env.DEV ? "dev" : "beta";
}

export function resolveStageVariant(
  stageLabel: string,
  mode: EnvironmentIdentificationMode,
): StageVariant | null {
  if (mode === "nightly-artwork") return "nightly";
  if (mode === "dev-artwork") return "dev";
  if (mode !== "artwork") return null;
  return stageLabel === "nightly" || stageLabel === "dev" ? stageLabel : null;
}

export function resolveStagePillLabel(stageLabel: string): string | null {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- release channel names
  if (stageLabel === "dev") return "Dev";
  // oxlint-disable-next-line t3code/no-untranslated-copy -- release channel names
  if (stageLabel === "nightly") return "Nightly";
  return null;
}

const VIEW_BOX = "0 0 8192 96";
const stop = (offset: string, color: string, opacity?: string) =>
  `<stop offset="${offset}" style="stop-color:var(${color})"${opacity === undefined ? "" : ` stop-opacity="${opacity}"`}/>`;

const STARS: ReadonlyArray<readonly [number, number, number, number]> = [
  [14, 10, 0.6, 0.85],
  [38, 22, 0.4, 0.55],
  [58, 8, 0.5, 0.7],
  [84, 16, 0.4, 0.5],
  [104, 7, 0.6, 0.8],
  [126, 20, 0.4, 0.55],
  [148, 11, 0.5, 0.7],
  [170, 24, 0.4, 0.5],
  [192, 9, 0.6, 0.8],
  [214, 18, 0.4, 0.55],
  [236, 8, 0.5, 0.7],
  [258, 20, 0.45, 0.6],
  [278, 11, 0.55, 0.75],
  [26, 34, 0.4, 0.45],
  [118, 34, 0.4, 0.45],
  [202, 32, 0.4, 0.5],
  [268, 34, 0.4, 0.45],
];
const SPARKLES: ReadonlyArray<readonly [number, number]> = [
  [70, 28],
  [160, 36],
  [246, 26],
];

const nightlyArt = `<svg data-stage-art="nightly" class="h-full w-full" fill="none" preserveAspectRatio="xMinYMin slice" viewBox="${VIEW_BOX}" xmlns="http://www.w3.org/2000/svg"><defs>
<linearGradient id="stage-night-sky" x1="24" y1="0" x2="264" y2="96" gradientUnits="userSpaceOnUse" spreadMethod="reflect">${stop("0", "--stage-night-bottom")}${stop("0.5", "--stage-night-mid")}${stop("1", "--stage-night-top")}</linearGradient>
<radialGradient id="stage-night-glow" cx="0" cy="0" r="1" gradientTransform="translate(216 18) rotate(137) scale(120 84)" gradientUnits="userSpaceOnUse">${stop("0", "--stage-night-glow-highlight", "0.4")}${stop("0.5", "--stage-night-glow-secondary", "0.16")}${stop("1", "--stage-night-bottom", "0")}</radialGradient>
<linearGradient id="stage-night-cloud" x1="0" y1="60" x2="288" y2="96" gradientUnits="userSpaceOnUse">${stop("0", "--stage-night-highlight", "0.5")}${stop("0.52", "--stage-night-secondary", "0.62")}${stop("1", "--stage-night-tertiary", "0.5")}</linearGradient>
<filter id="stage-night-soft" x="-24" y="-24" width="336" height="144" filterUnits="userSpaceOnUse"><feGaussianBlur stdDeviation="4"/></filter>
<pattern id="stage-night-stars" width="288" height="96" patternUnits="userSpaceOnUse"><g style="fill:var(--stage-night-line)">${STARS.map(([cx, cy, r, opacity]) => `<circle cx="${cx}" cy="${cy}" r="${r}" fill-opacity="${opacity}"/>`).join("")}</g><g style="stroke:var(--stage-night-sparkle)" stroke-linecap="round" stroke-opacity="0.7" stroke-width="0.6">${SPARKLES.map(([x, y]) => `<path d="M${x - 1.5} ${y}H${x + 1.5}"/><path d="M${x} ${y - 1.5}V${y + 1.5}"/>`).join("")}</g></pattern>
<pattern id="stage-night-glows" width="640" height="96" patternUnits="userSpaceOnUse"><rect width="640" height="96" fill="url(#stage-night-glow)"/></pattern>
</defs>
<rect width="100%" height="96" fill="url(#stage-night-sky)"/><rect width="100%" height="96" fill="url(#stage-night-glows)"/><rect width="100%" height="96" fill="url(#stage-night-stars)"/>
<g filter="url(#stage-night-soft)"><path d="M-12 88C-12 74 0 63 14 63C18 50 30 41 44 41C58 41 70 49 74 62C79 57 86 54 94 54C110 54 123 66 124 82C132 83 138 88 141 96H-12V88Z" fill="url(#stage-night-cloud)"/></g>
<g filter="url(#stage-night-soft)"><path d="M150 96C151 84 161 75 173 75C176 64 186 57 198 57C210 57 220 64 223 75C231 75 238 80 241 87C250 87 257 91 260 96H150Z" fill="url(#stage-night-cloud)" fill-opacity="0.8"/></g>
</svg>`;

const devArt = `<svg data-stage-art="blueprint" class="h-full w-full" fill="none" preserveAspectRatio="xMinYMin slice" viewBox="${VIEW_BOX}" xmlns="http://www.w3.org/2000/svg"><defs>
<linearGradient id="stage-bp-paper" x1="60" y1="0" x2="220" y2="96" gradientUnits="userSpaceOnUse" spreadMethod="reflect">${stop("0", "--stage-art-bottom")}${stop("0.5", "--stage-art-mid")}${stop("1", "--stage-art-top")}</linearGradient>
<radialGradient id="stage-bp-glow" cx="0" cy="0" r="1" gradientTransform="translate(216 14) rotate(137) scale(120 84)" gradientUnits="userSpaceOnUse">${stop("0", "--stage-art-highlight", "0.4")}${stop("0.52", "--stage-art-secondary", "0.16")}${stop("1", "--stage-art-bottom", "0")}</radialGradient>
<radialGradient id="stage-bp-glow-celeste" cx="0" cy="0" r="1" gradientTransform="translate(474 44) rotate(166) scale(156 92)" gradientUnits="userSpaceOnUse">${stop("0", "--stage-art-celeste-highlight", "0.34")}${stop("0.5", "--stage-art-celeste-secondary", "0.18")}${stop("1", "--stage-art-bottom", "0")}</radialGradient>
<radialGradient id="stage-bp-glow-violet" cx="0" cy="0" r="1" gradientTransform="translate(704 18) rotate(145) scale(132 88)" gradientUnits="userSpaceOnUse">${stop("0", "--stage-art-violet-highlight", "0.3")}${stop("0.52", "--stage-art-tertiary", "0.14")}${stop("1", "--stage-art-bottom", "0")}</radialGradient>
<pattern id="stage-bp-grid-minor" width="8" height="8" patternUnits="userSpaceOnUse"><path d="M8 0H0V8" style="stroke:var(--stage-art-grid-line)" stroke-opacity="0.14" stroke-width="0.5"/></pattern>
<pattern id="stage-bp-grid-major" width="32" height="32" patternUnits="userSpaceOnUse"><path d="M32 0H0V32" style="stroke:var(--stage-art-grid-line)" stroke-opacity="0.26" stroke-width="0.6"/></pattern>
<pattern id="stage-bp-ruler" width="32" height="6" patternUnits="userSpaceOnUse"><path d="M4 0V2.5M12 0V2.5M20 0V4M28 0V2.5" style="stroke:var(--stage-art-line)" stroke-opacity="0.5" stroke-width="0.5"/></pattern>
<pattern id="stage-bp-glows" width="768" height="96" patternUnits="userSpaceOnUse"><rect width="768" height="96" fill="url(#stage-bp-glow)"/><rect width="768" height="96" fill="url(#stage-bp-glow-celeste)"/><rect width="768" height="96" fill="url(#stage-bp-glow-violet)"/></pattern>
<pattern id="stage-bp-annotations" width="768" height="96" patternUnits="userSpaceOnUse">
<g style="stroke:var(--stage-art-line)" stroke-linecap="round" stroke-opacity="0.6" stroke-width="0.7"><path d="M180 64H264" stroke-dasharray="5 4"/><path d="M180 61V67M264 61V67"/><path d="M276 10V44" stroke-dasharray="4 4" stroke-opacity="0.5"/><path d="M273 10H279M273 44H279" stroke-opacity="0.5"/><path d="M348 30H428" stroke-dasharray="3.5 5" stroke-opacity="0.5"/><path d="M348 27V33M428 27V33" stroke-opacity="0.5"/><path d="M512 48V80" stroke-dasharray="5 3" stroke-opacity="0.45"/><path d="M509 48H515M509 80H515" stroke-opacity="0.45"/><path d="M590 70H724" stroke-dasharray="7 4" stroke-opacity="0.55"/><path d="M590 67V73M724 67V73" stroke-opacity="0.55"/></g>
<g style="stroke:var(--stage-art-line)" stroke-linecap="round" stroke-opacity="0.55" stroke-width="0.6"><path d="M34 60L38 64M38 60L34 64"/><path d="M228 26H234M231 23V29"/><path d="M143 51H149M146 48V54"/><path d="M316 16L322 22M322 16L316 22"/><path d="M468 70H476M472 66V74"/><path d="M558 28L564 34M564 28L558 34"/><path d="M742 44H750M746 40V48"/></g>
<g style="stroke:var(--stage-art-line)" stroke-opacity="0.35" stroke-width="0.6"><circle cx="196" cy="38" r="13" stroke-dasharray="3.5 4"/><path d="M196 33V43M191 38H201" stroke-opacity="0.6" stroke-width="0.4"/><circle cx="414" cy="64" r="10" stroke-dasharray="2.5 3.5"/><path d="M414 60V68M410 64H418" stroke-opacity="0.6" stroke-width="0.4"/><circle cx="648" cy="32" r="15" stroke-dasharray="4 5"/><path d="M648 26V38M642 32H654" stroke-opacity="0.6" stroke-width="0.4"/></g>
</pattern>
</defs>
<rect width="100%" height="96" fill="url(#stage-bp-paper)"/><rect width="100%" height="96" fill="url(#stage-bp-glows)"/><rect width="100%" height="96" fill="url(#stage-bp-grid-minor)"/><rect width="100%" height="96" fill="url(#stage-bp-grid-major)"/><rect width="100%" height="6" fill="url(#stage-bp-ruler)"/><rect width="100%" height="96" fill="url(#stage-bp-annotations)"/>
</svg>`;

let drawings = 0;

/**
 * Each copy gets its own gradient and pattern ids, as apps/web's useId prefix: `url(#id)` resolves
 * to the document's first match, and a copy in a hidden sidebar or kept-alive thread paints nothing.
 */
const uniqueIds = (art: string) => {
  drawings += 1;
  return art
    .replaceAll('id="stage-', `id="art${drawings}-stage-`)
    .replaceAll("url(#stage-", `url(#art${drawings}-stage-`);
};

// Html's SVG vocabulary has no filter primitives (feGaussianBlur), so the static art is parsed here.
const DrawStageArt = Mount.make(
  "DrawStageArt",
  { args: { variant: StageVariant } },
  (node: HTMLElement, { variant }) =>
    Effect.sync(() => {
      node.innerHTML = uniqueIds(variant === "nightly" ? nightlyArt : devArt);
      return Component.noop;
    }),
);

export function StageBackdrop<M>(h: Html.H<M>, variant: StageVariant) {
  return h.div
    .key(`stage-${variant}`)
    .attr("aria-hidden", "true")
    .class(
      "sidebar-stage-backdrop pointer-events-none absolute inset-x-0 top-0 z-0 h-20 select-none overflow-hidden",
    )
    .onMount(DrawStageArt({ variant }));
}
