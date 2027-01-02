import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import type { CaptainIcon } from "@t3tools/contracts/orchestrationV2";
import type { SidebarRowLayout } from "./threadRowLayout.ts";
import { msg, type M } from "gt-i18n";

import type { EnvironmentThreadShell } from "./state/models.ts";

// The colors of the blueprint and nightly T3 app icons.
const BLUEPRINT = ["#4b9dff", "#1538d0"] as const;
const NIGHTLY = ["#3f45b5", "#32155b"] as const;

/** The bar of the T in the T3 logo. Every mark wears it, like the brim of a captain's cap. */
const BAR = "M6 5h20v6H6z";

/** T3 Code's own captain marks, drawn in white on a 32 by 32 tile. */
const MARKS = {
  chevrons: {
    tile: BLUEPRINT,
    path: "M6 13h6l4 3.2 4-3.2h6l-10 7.5zM6 20h6l4 3.2 4-3.2h6l-10 7.5z",
  },
  peaks: {
    tile: BLUEPRINT,
    path: "M16 12.5L26 20h-6l-4-3.2-4 3.2H6zM16 19.5L26 27h-6l-4-3.2-4 3.2H6z",
  },
  diamond: {
    tile: BLUEPRINT,
    path: "M16 12.8l7.2 7.2-7.2 7.2L8.8 20zM16 17.3L13.3 20l2.7 2.7 2.7-2.7z",
  },
  ring: {
    tile: BLUEPRINT,
    path: "M16 13a7 7 0 1 1 0 14 7 7 0 0 1 0-14zm0 4.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z",
  },
  arc: { tile: NIGHTLY, path: "M6 13h20a10 10 0 0 1-20 0zM11.5 13a4.5 4.5 0 0 0 9 0z" },
  orbit: {
    tile: NIGHTLY,
    path: "M10.5 15.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9zM21.5 15.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9z",
  },
  star: {
    tile: NIGHTLY,
    path: "M16 12.5l2.3 5.2L24 20l-5.7 2.3L16 27.5l-2.3-5.2L8 20l5.7-2.3z",
  },
};

type CaptainMark = keyof typeof MARKS;

export const CAPTAIN_MARKS = [
  { name: "chevrons", label: msg({ context: "name of a captain icon" })`Chevrons` },
  { name: "peaks", label: msg({ context: "name of a captain icon" })`Peaks` },
  { name: "diamond", label: msg({ context: "name of a captain icon" })`Diamond` },
  { name: "ring", label: msg({ context: "name of a captain icon" })`Ring` },
  { name: "arc", label: msg({ context: "name of a captain icon" })`Arc` },
  { name: "orbit", label: msg({ context: "name of a captain icon" })`Orbit` },
  { name: "star", label: msg({ context: "name of a captain icon" })`Star` },
] as const satisfies ReadonlyArray<{ name: CaptainMark; label: unknown }>;

/** The mark a captain has until the user picks an icon. Its id decides, so every client agrees. */
export function defaultCaptainIcon(threadId: string) {
  let index = 0;
  for (const char of threadId) index = (index * 31 + char.charCodeAt(0)) % CAPTAIN_MARKS.length;
  return { kind: "t3" as const, name: CAPTAIN_MARKS[index]!.name };
}

/** The icon to draw for a thread, null for one that is not a captain. */
export const captainIconOf = (
  thread: Pick<EnvironmentThreadShell, "id" | "captain">,
): CaptainIcon | null =>
  thread.captain ? (thread.captain.icon ?? defaultCaptainIcon(thread.id)) : null;

/** Whether a captain's icon can change: its server has to keep it. Permission is the caller's check. */
export const canSetCaptainIcon = (
  thread: Pick<EnvironmentThreadShell, "captain">,
  capabilities: ExecutionEnvironmentCapabilities | undefined,
): boolean => thread.captain != null && capabilities?.captainIcons === true;

/**
 * A captain's icon sits where its project's would. This adds that place before the title to a row
 * layout without one: a group of one project, or a layout the user took the project icon out of.
 */
export function withCaptainIconSlot(layout: SidebarRowLayout): SidebarRowLayout {
  const lines = ["top", "middle", "bottom"] as const;
  if (lines.some((line) => layout[line].some(({ id }) => id === "projectIcon"))) return layout;
  const line = lines.find((name) => layout[name].some(({ id }) => id === "title"));
  if (line === undefined) return layout;
  const slot = { id: "projectIcon", form: null, key: "projectIcon" } as const;
  return {
    ...layout,
    [line]: layout[line].flatMap((token) => (token.id === "title" ? [slot, token] : [token])),
  };
}

/** A mark from a newer client draws as chevrons. */
export function captainMarkSvg(name: string): string {
  const { tile, path } = Object.hasOwn(MARKS, name) ? MARKS[name as CaptainMark] : MARKS.chevrons;
  // The light edge keeps the dark tile visible on a dark sidebar.
  return `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><defs><linearGradient id="tile" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${tile[0]}"/><stop offset="1" stop-color="${tile[1]}"/></linearGradient></defs><rect width="32" height="32" rx="8" fill="url(#tile)"/><rect x="0.75" y="0.75" width="30.5" height="30.5" rx="7.25" fill="none" stroke="#fff" stroke-opacity="0.2" stroke-width="1.5"/><path fill="#fff" fill-rule="evenodd" d="${BAR}${path}"/></svg>`;
}

const MENU_ID = "captain-icon";

/** The marks as a submenu, for clients whose menus are native. `on` marks the current choice. */
export const captainIconMenu = (current: CaptainIcon | undefined, resolve: M) => ({
  id: MENU_ID,
  title: resolve(msg("Captain icon")),
  choices: [
    { id: `${MENU_ID}:`, title: resolve(msg("Default icon")), on: current === undefined },
    ...CAPTAIN_MARKS.map(({ name, label }) => ({
      id: `${MENU_ID}:${name}`,
      title: resolve(label),
      on: current?.kind === "t3" && current.name === name,
    })),
  ],
});

/** The icon an entry of `captainIconMenu` sets, null for the default, undefined for other entries. */
export function captainIconOfMenu(action: string): CaptainIcon | null | undefined {
  if (!action.startsWith(`${MENU_ID}:`)) return undefined;
  const name = action.slice(MENU_ID.length + 1);
  return name === "" ? null : { kind: "t3", name };
}
