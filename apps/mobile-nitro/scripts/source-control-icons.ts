// oxlint-disable effecttsgo/node-builtin-import -- a one-off generator script, not app code.
// Writes the source control host and issue tracker marks Settings shows as bundled SVGs (React
// Nitro has no runtime SVG), from the same artwork apps/mobile draws. A `currentColor` mark is
// written black and drawn as a tinted mask; any other keeps its colors. Run after a mark changes:
//   vp run source-control-icons
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  isMonochromeSourceControlIcon,
  sourceControlClients,
  type SourceControlIcon,
} from "@t3tools/client-runtime/source-control-clients";

// apps/mobile/src/features/settings/components/IssueTrackerSection.tsx's TRACKER_MARKS.
const TRACKER_MARKS: Record<string, { readonly box: number; readonly path: string }> = {
  plane: {
    box: 24,
    path: "M0 5.358a.854.854 0 0 1 1.235-.767L6.134 7.05v5.768c0 .81.456 1.553 1.179 1.915l4.42 2.218v1.692a.853.853 0 0 1-1.235.766L1.18 14.732A2.14 2.14 0 0 1 0 12.817zm6.134 0a.853.853 0 0 1 1.235-.766l4.898 2.458v5.768c0 .81.457 1.552 1.18 1.915l4.42 2.218v1.692a.853.853 0 0 1-1.235.765l-4.899-2.457v-5.769a2.14 2.14 0 0 0-1.179-1.914L6.134 7.05zm6.133 0a.853.853 0 0 1 1.235-.766l9.319 4.676A2.14 2.14 0 0 1 24 11.182v7.46a.853.853 0 0 1-1.235.766l-4.899-2.457v-5.769a2.14 2.14 0 0 0-1.179-1.914l-4.42-2.218z",
  },
  jira: {
    box: 24,
    path: "M11.571 11.513H0a5.218 5.218 0 0 0 5.232 5.215h2.13v2.057A5.215 5.215 0 0 0 12.575 24V12.518a1.005 1.005 0 0 0-1.005-1.005zm5.723-5.756H5.736a5.215 5.215 0 0 0 5.215 5.214h2.129v2.058a5.218 5.218 0 0 0 5.215 5.214V6.758a1.001 1.001 0 0 0-1.001-1.001zM23.013 0H11.455a5.215 5.215 0 0 0 5.215 5.215h2.129v2.057A5.215 5.215 0 0 0 24 12.483V1.005A1.001 1.001 0 0 0 23.013 0Z",
  },
  linear: {
    box: 100,
    path: "M1.225 61.523c-.222-.949.908-1.546 1.597-.857l36.512 36.512c.69.69.092 1.82-.857 1.597C20.15 94.612 5.388 79.85 1.225 61.523ZM.002 46.889a.99.99 0 0 0 .29.76l52.062 52.061a.99.99 0 0 0 .76.29c2.765-.169 5.47-.559 8.1-1.152.75-.169 1.014-1.084.47-1.63L2.784 38.32c-.545-.545-1.46-.28-1.63.47A50.229 50.229 0 0 0 .002 46.89ZM4.472 29.34a.99.99 0 0 0 .208 1.104l64.878 64.877a.99.99 0 0 0 1.104.208 50.293 50.293 0 0 0 5.807-3.132.99.99 0 0 0 .154-1.53L9.135 23.38a.99.99 0 0 0-1.53.154 50.29 50.29 0 0 0-3.132 5.807ZM12.293 18.229c-.309-.309-.334-.803-.045-1.13C21.376 6.626 34.637 0 49.45 0 76.869 0 99.1 22.231 99.1 49.65c0 14.813-6.626 28.074-17.099 37.202-.327.29-.821.264-1.13-.045L12.293 18.23Z",
  },
};

const paint = (value: string | { readonly gradient: string } | undefined) =>
  value === undefined
    ? "none"
    : typeof value === "string"
      ? value === "currentColor"
        ? "#000000"
        : value
      : `url(#${value.gradient})`;

function svg(icon: SourceControlIcon): string {
  const defs = (icon.gradients ?? []).map(
    (gradient) =>
      `<linearGradient id="${gradient.id}" x1="${gradient.x1}" y1="${gradient.y1}" x2="${gradient.x2}" y2="${gradient.y2}"` +
      (gradient.transform ? ` gradientTransform="${gradient.transform}"` : "") +
      ' gradientUnits="userSpaceOnUse">' +
      gradient.stops
        .map(
          (stop) =>
            `<stop offset="${stop.offset}" stop-color="${stop.color}"` +
            (stop.opacity === undefined ? "" : ` stop-opacity="${stop.opacity}"`) +
            "/>",
        )
        .join("") +
      "</linearGradient>",
  );
  const paths = icon.paths.map(
    (path) =>
      `<path d="${path.d}" fill="${paint(path.fill)}"` +
      (path.fillRule ? ` fill-rule="${path.fillRule}"` : "") +
      (path.fillOpacity === undefined ? "" : ` fill-opacity="${path.fillOpacity}"`) +
      (path.stroke ? ` stroke="${paint(path.stroke)}"` : "") +
      (path.strokeWidth === undefined ? "" : ` stroke-width="${path.strokeWidth}"`) +
      "/>",
  );
  const [, , width, height] = icon.viewBox.split(" ");
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${icon.viewBox}" width="${width}" height="${height}">` +
    (defs.length > 0 ? `<defs>${defs.join("")}</defs>` : "") +
    paths.join("") +
    "</svg>\n"
  );
}

const marks = new Map<string, SourceControlIcon>();
for (const definition of sourceControlClients.definitions) {
  if (definition.icon) marks.set(definition.kind, definition.icon);
}
for (const [tracker, mark] of Object.entries(TRACKER_MARKS)) {
  marks.set(`tracker-${tracker}`, {
    viewBox: `0 0 ${mark.box} ${mark.box}`,
    paths: [{ d: mark.path, fill: "currentColor" }],
  });
}

const directory = NodePath.join(import.meta.dirname, "../src/features/settings/sourceControlIcons");
NodeFS.rmSync(directory, { recursive: true, force: true });
NodeFS.mkdirSync(directory, { recursive: true });
const imports: string[] = [];
const entries: string[] = [];
for (const [kind, icon] of [...marks].toSorted(([a], [b]) => a.localeCompare(b))) {
  const name = kind.replace(/[^A-Za-z0-9]/g, "");
  NodeFS.writeFileSync(NodePath.join(directory, `${kind}.svg`), svg(icon));
  imports.push(`import ${name} from "./${kind}.svg";`);
  entries.push(
    `  ${JSON.stringify(kind)}: { image: ${name}, tinted: ${isMonochromeSourceControlIcon(icon)} },`,
  );
}
NodeFS.writeFileSync(
  NodePath.join(directory, "index.ts"),
  "// Generated by scripts/source-control-icons.ts.\n" +
    'import type { ImageLoader } from "nitro-ui-renderer/hybrids";\n\n' +
    imports.join("\n") +
    "\n\n/** Host kinds, and `tracker-<kind>` for issue trackers. A tinted mark is drawn as a mask. */\n" +
    "export const sourceControlMarks: Record<string, { image: ImageLoader; tinted: boolean }> = {\n" +
    entries.join("\n") +
    "\n};\n",
);
console.log(`Wrote ${marks.size} source control marks to ${directory}`);
