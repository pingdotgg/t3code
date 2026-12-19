import type { SidebarRowLayout, SidebarRowToken } from "@t3tools/client-runtime/thread-row-layout";

export * from "@t3tools/client-runtime/thread-row-layout";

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

/** A spacer-only bottom line in a grouped row holds the trailing icons below the title. */
export function groupedSidebarRowLayout(layout: SidebarRowLayout): SidebarRowLayout {
  if (layout.bottom.length === 0 || layout.bottom.some((token) => token.id !== "spacer"))
    return layout;
  const line = layout.middle.some((token) => token.id === "title") ? "middle" : "top";
  const title = layout[line].findIndex((token) => token.id === "title");
  const end = layout[line].filter(
    (token, index) => index > title && (token.id === "agents" || token.id === "pullRequest"),
  );
  if (end.length === 0) return layout;
  return {
    ...layout,
    [line]: layout[line].filter((token) => !end.includes(token)),
    bottom: [...layout.bottom, ...end],
  };
}
