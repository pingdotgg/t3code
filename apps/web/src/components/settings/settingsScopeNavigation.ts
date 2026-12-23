import { redirect, type ParsedLocation, type SearchMiddleware } from "@tanstack/react-router";

import { validateSettingsScopeSearch, type SettingsScopeSearch } from "./settingsScope";
import { movedSettingsPath } from "./settingsSearch";

export function validateSettingsRouteSearch(
  raw: Record<string, unknown>,
): SettingsScopeSearch & { pane?: 1 | undefined } {
  const scope = validateSettingsScopeSearch(raw);
  const pane = raw.pane === 1 || raw.pane === "1" ? { pane: 1 as const } : {};
  if (
    typeof raw.environmentId === "string" &&
    raw.environmentId.trim().length > 0 &&
    scope.machine === undefined &&
    scope.project === undefined
  ) {
    return { ...scope, machine: raw.environmentId, ...pane };
  }
  return { ...scope, ...pane };
}

const SCOPE_KEYS = [
  "project",
  "machine",
  "checkout",
] as const satisfies readonly (keyof SettingsScopeSearch)[];
const TARGET_INPUT_KEYS = [...SCOPE_KEYS, "environmentId"];

export const retainSettingsScope: SearchMiddleware<
  SettingsScopeSearch & { pane?: 1 | undefined }
> = ({ search, next }) => {
  const result = next(search);
  const plane = Object.hasOwn(result, "pane") ? {} : search.pane === 1 ? { pane: 1 as const } : {};
  if (TARGET_INPUT_KEYS.some((key) => Object.hasOwn(result, key))) return { ...plane, ...result };
  const previousScope = Object.fromEntries(
    SCOPE_KEYS.filter((key) => search[key] !== undefined).map((key) => [key, search[key]]),
  );
  return { ...previousScope, ...plane, ...result };
};

export function redirectSettingsEntry({ location }: { location: ParsedLocation }) {
  const pathname = location.pathname.replace(/\/+$/, "");
  if (pathname === "/settings") {
    throw redirect({ to: "/settings/general", replace: true });
  }
  const moved = movedSettingsPath(pathname, location.hash);
  if (moved) throw redirect({ to: moved, search: true, hash: true, replace: true });
}
