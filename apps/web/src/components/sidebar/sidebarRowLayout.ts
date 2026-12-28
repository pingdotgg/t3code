import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { SIDEBAR_ROW_LINES } from "@t3tools/shared/sidebarRowLayout";
import * as shared from "@t3tools/client-runtime/thread-row-layout";
import type {
  SidebarRowLayout,
  SidebarRowToken,
  StoredSidebarRowLayout,
} from "@t3tools/client-runtime/thread-row-layout";

export * from "@t3tools/client-runtime/thread-row-layout";

/** The names thread rows show: with one environment they would all say the same, so none do. */
export function rowEnvironmentLabels(
  environments: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>,
): ReadonlyMap<EnvironmentId, string> {
  return new Map(
    environments.length > 1
      ? environments.map(({ environmentId, label }) => [environmentId, label] as const)
      : [],
  );
}

/** This frontend's own default: the title and status, with the project on the line under them. */
const TWO_LINE_DEFAULT = {
  top: ["title", "time"],
  middle: [
    "projectIcon",
    "projectName",
    "environment:wide",
    "spacer",
    "terminals",
    "subagents",
    "pullRequest",
    "issues",
    "agents",
  ],
  bottom: [],
  hidden: ["branch:wide"],
} as const;

/**
 * Stored beside the lines once a layout is arranged in this frontend, whose editor starts from two
 * lines. Other frontends share the setting and ignore it.
 */
const ARRANGED_HERE = "arranged";

/**
 * A layout from another frontend with the title under the project name becomes two lines: the title
 * takes the top one, and everything else but the time joins the line below it.
 */
function twoLineRowLayout(layout: SidebarRowLayout): SidebarRowLayout {
  const title = [...layout.middle, ...layout.bottom].find((token) => token.id === "title");
  if (title === undefined || !layout.top.some((token) => token.id === "projectName")) return layout;
  const items = (tokens: ReadonlyArray<SidebarRowToken>) =>
    tokens.filter((token) => token.id !== "title" && token.id !== "spacer");
  const spacer = [...layout.top, ...layout.middle, ...layout.bottom].find(
    (token) => token.id === "spacer",
  ) ?? { id: "spacer", form: null, key: "spacer-0" };
  const top = items(layout.top);
  return {
    ...layout,
    top: [title, ...top.filter((token) => token.id === "time")],
    middle: [
      ...top.filter((token) => token.id !== "time"),
      spacer,
      ...items(layout.middle),
      ...items(layout.bottom),
    ],
    bottom: [],
  };
}

export function resolveSidebarRowLayout(stored: StoredSidebarRowLayout): SidebarRowLayout {
  if (stored[ARRANGED_HERE] !== undefined) return shared.resolveSidebarRowLayout(stored);
  return SIDEBAR_ROW_LINES.some((line) => stored[line]?.length)
    ? twoLineRowLayout(shared.resolveSidebarRowLayout(stored))
    : shared.resolveSidebarRowLayout({}, TWO_LINE_DEFAULT);
}

export const DEFAULT_SIDEBAR_ROW_LAYOUT = resolveSidebarRowLayout({});

export const isDefaultSidebarRowLayout = (layout: SidebarRowLayout) =>
  shared.isDefaultSidebarRowLayout(layout, TWO_LINE_DEFAULT);

export function storedSidebarRowLayout(layout: SidebarRowLayout): StoredSidebarRowLayout {
  const stored = shared.storedSidebarRowLayout(layout, TWO_LINE_DEFAULT);
  return Object.keys(stored).length === 0 ? stored : { ...stored, [ARRANGED_HERE]: [] };
}

/**
 * A grouped card stays compact: the title takes the project name's place beside the project icon,
 * and the line it held folds away. Layouts that hide the project name, or already start with the
 * title, stay as they are.
 */
export function groupedCardRowLayout(layout: SidebarRowLayout): SidebarRowLayout {
  const shown = [...layout.top, ...layout.middle, ...layout.bottom];
  const projectName = shown.find((token) => token.id === "projectName");
  const title = shown.find((token) => token.id === "title");
  if (projectName === undefined || title === undefined || layout.top.includes(title)) {
    return layout;
  }
  const swap = (tokens: ReadonlyArray<SidebarRowToken>) =>
    tokens.flatMap((token) =>
      token.id === "projectName" ? [title] : token.id === "title" ? [] : [token],
    );
  return {
    ...layout,
    top: swap(layout.top),
    middle: swap(layout.middle),
    bottom: swap(layout.bottom),
    hidden: [...layout.hidden, projectName],
  };
}

const SHARED_TEXT_CLASS_NAME = "min-w-0 max-w-max basis-0 grow-[100]";

/**
 * Text items split a crowded line evenly and give back what they don't need, so a short branch
 * keeps its full width beside a long project name. Spacers get only what the text leaves over.
 */
export function sidebarRowItemFlexClassName(token: SidebarRowToken, titleStretches: boolean) {
  switch (token.id) {
    case "spacer":
      return "min-w-0 flex-1";
    case "title":
      // A crowded line still leaves the title a few characters.
      return titleStretches
        ? "min-w-12 basis-0 grow-[100]"
        : "min-w-12 max-w-max basis-0 grow-[100]";
    case "projectName":
      return SHARED_TEXT_CLASS_NAME;
    case "branch":
    case "environment":
      return token.form === "compact" ? "shrink-0" : SHARED_TEXT_CLASS_NAME;
    default:
      return "shrink-0";
  }
}
