import type { SidebarRowToken } from "@t3tools/client-runtime/thread-row-layout";

export * from "@t3tools/client-runtime/thread-row-layout";

/**
 * Joins lines into one after `keep` drops items. A spacer that pushed against a dropped item goes
 * with it; one that already began or ended its line stays, so a leading spacer still right-aligns.
 */
export function joinSidebarRowLines(
  lines: ReadonlyArray<ReadonlyArray<SidebarRowToken>>,
  keep: (token: SidebarRowToken) => boolean,
) {
  const joined: SidebarRowToken[] = [];
  for (const line of lines) {
    const kept = line.filter(keep);
    kept.forEach((token, index) => {
      if (token.id === "spacer") {
        const hasItem = (tokens: ReadonlyArray<SidebarRowToken>) =>
          tokens.some((other) => other.id !== "spacer");
        const original = line.indexOf(token);
        if (
          hasItem(line.slice(0, original)) !== hasItem(kept.slice(0, index)) ||
          hasItem(line.slice(original + 1)) !== hasItem(kept.slice(index + 1)) ||
          !hasItem(kept) ||
          joined.at(-1)?.id === "spacer"
        ) {
          return;
        }
      }
      joined.push(token);
    });
  }
  return joined;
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
