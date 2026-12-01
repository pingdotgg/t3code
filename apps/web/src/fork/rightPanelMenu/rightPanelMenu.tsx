import { Link } from "@tanstack/react-router";

import { Button } from "../../components/ui/button";
import { MenuItem } from "../../components/ui/menu";
import type { SettingsPath } from "../../components/settings/settingsSearch";
import { useClientSettings } from "../../hooks/useSettings";
import { isBoardHost, useBoardHostRole, useIsBoardHost } from "../whiteboard/role";
import {
  type ArrangedAction,
  arrangeSurfaceActions,
  type MenuAction,
  parseMenuLayer,
} from "./menu.logic";

const RIGHT_PANEL_SETTINGS_PATH = "/settings/right-panel" satisfies SettingsPath;

/**
 * The "+" menu or launcher items after built-in defaults, the machine's choices, and this
 * browser's choices. Off a board host, this hook returns upstream's list unchanged.
 */
export function useArrangedSurfaceActions<A extends MenuAction>(
  actions: ReadonlyArray<A>,
): ReadonlyArray<ArrangedAction<A>> {
  const role = useBoardHostRole();
  const browser = useClientSettings((settings) => settings.rightPanelMenuOverrides);
  if (role === "off") return actions as ReadonlyArray<ArrangedAction<A>>;
  // While the role is unknown, apply the built-in defaults and browser choices with no machine
  // layer, so default-hidden items do not flash in before the server config arrives.
  const machine = isBoardHost(role) ? parseMenuLayer(role.menu) : {};
  return arrangeSurfaceActions(actions, machine, parseMenuLayer(browser));
}

/** The settings nav with Right panel after Keybindings, on a board host only. */
export function useForkSettingsNavGroups<
  Group extends { readonly paths: ReadonlyArray<SettingsPath> },
>(groups: ReadonlyArray<Group>): ReadonlyArray<Group> {
  const offered = useIsBoardHost();
  if (!offered) return groups;
  return groups.map((group) => ({
    ...group,
    paths: group.paths.flatMap((path) =>
      path === "/settings/keybindings" ? [path, RIGHT_PANEL_SETTINGS_PATH] : [path],
    ),
  }));
}

const ALL_HIDDEN = "All items are hidden.";
const OPEN_SETTINGS = "Settings > Right panel";

/**
 * Shown in place of a launcher or "+" menu whose items are all hidden. Links to Settings > Right
 * panel only on a board host, since that page does not exist elsewhere.
 */
export function AllMenuItemsHidden(props: { readonly in: "launcher" | "menu" }) {
  const settingsOffered = useIsBoardHost();
  if (!settingsOffered) {
    return props.in === "menu" ? (
      <MenuItem disabled>{ALL_HIDDEN}</MenuItem>
    ) : (
      <p className="text-center text-muted-foreground text-sm">{ALL_HIDDEN}</p>
    );
  }
  if (props.in === "menu") {
    return (
      <MenuItem render={<Link to={RIGHT_PANEL_SETTINGS_PATH} />}>
        {ALL_HIDDEN} {OPEN_SETTINGS}
      </MenuItem>
    );
  }
  return (
    <p className="text-center text-muted-foreground text-sm">
      {ALL_HIDDEN}{" "}
      <Button size="xs" variant="link" render={<Link to={RIGHT_PANEL_SETTINGS_PATH} />}>
        {OPEN_SETTINGS}
      </Button>
    </p>
  );
}
