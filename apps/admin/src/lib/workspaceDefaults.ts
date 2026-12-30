import type { CabriCodeWorkspaceDefaultsUpdateInput } from "@t3tools/contracts/cabricodeAdmin";
import type { CabriCodeOrgId, CabriCodeWorkspaceDefaults } from "@t3tools/contracts/cabricodeCloud";

import { callAdmin } from "./adminApi";
import { DEFAULT_STORED_SIDEBAR_ROW_LAYOUT, type StoredSidebarRowLayout } from "./sharedThemes";

export const updateDefaults = (
  orgId: CabriCodeOrgId,
  payload: CabriCodeWorkspaceDefaultsUpdateInput,
) => callAdmin((client) => client.orgThemesAdmin.updateDefaults({ params: { orgId }, payload }));

const { top, bottom } = DEFAULT_STORED_SIDEBAR_ROW_LAYOUT;
/** shortcut: arrangements to pick from; any other one can be set through the API. */
export const ROW_LAYOUTS: ReadonlyArray<{
  readonly value: string;
  readonly label: string;
  readonly layout: StoredSidebarRowLayout;
}> = [
  { value: "standard", label: "Standard", layout: DEFAULT_STORED_SIDEBAR_ROW_LAYOUT },
  {
    value: "compact",
    label: "Compact, title on one line",
    layout: {
      top: ["projectIcon", "title", "spacer", "agents", "time"],
      middle: [],
      bottom: [],
      hidden: [
        "projectName",
        "environment:wide",
        "branch:wide",
        "terminals",
        "subagents",
        "pullRequest",
        "issues",
      ],
    },
  },
  {
    value: "detailed",
    label: "Detailed, with branch",
    layout: {
      top,
      middle: ["title:wrap"],
      bottom: ["branch:wide", ...bottom],
      hidden: [],
    },
  },
];

const sameItems = (left: ReadonlyArray<string> = [], right: ReadonlyArray<string> = []) =>
  left.length === right.length && left.every((item, index) => item === right[index]);

/** Null for no default, and `custom` for a layout that is none of these. */
export const rowLayoutValue = (layout: StoredSidebarRowLayout | null): string | null =>
  layout === null
    ? null
    : (ROW_LAYOUTS.find((option) =>
        ["top", "middle", "bottom", "hidden", "keep"].every((line) =>
          sameItems(option.layout[line], layout[line]),
        ),
      )?.value ?? "custom");

/** One model on each line. */
export const modelsOf = (text: string): ReadonlyArray<string> => [
  ...new Set(
    text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== ""),
  ),
];

/** What differs, so that saving one default does not apply another again. */
export const changedDefaults = <Values extends Partial<CabriCodeWorkspaceDefaults>>(
  saved: CabriCodeWorkspaceDefaults,
  next: Values,
): Partial<Values> =>
  Object.fromEntries(
    Object.entries(next).filter(
      ([name, value]) =>
        JSON.stringify(value) !== JSON.stringify(saved[name as keyof CabriCodeWorkspaceDefaults]),
    ),
  ) as Partial<Values>;
