import { useAtomValue } from "@effect/atom-react";
import { diffColorOverrides } from "@t3tools/client-runtime/diff-colors";
import { useMemo } from "react";

import { preferencesAtom } from "../../state/preferences.ts";
import { useTheme } from "../../ui/theme.ts";
import { createNativeReviewDiffTheme } from "./nativeReviewDiffAdapter.ts";

function useDiffColorOverrides() {
  const { appearance } = useTheme();
  return diffColorOverrides(
    useAtomValue(preferencesAtom, (preferences) => preferences.diffColorScheme),
    appearance === "dark" ? "dark" : "light",
  );
}

/** The colors of added and removed line counts. */
export function useDiffCountColors() {
  const theme = useTheme();
  const overrides = useDiffColorOverrides();
  return {
    added: overrides?.addText ?? theme.online,
    removed: overrides?.deleteText ?? theme.danger,
  };
}

export function useNativeReviewDiffTheme() {
  const theme = useTheme();
  const overrides = useDiffColorOverrides();
  return useMemo(
    () => ({
      ...createNativeReviewDiffTheme(theme, theme.appearance === "dark"),
      ...overrides,
    }),
    [theme, overrides],
  );
}
