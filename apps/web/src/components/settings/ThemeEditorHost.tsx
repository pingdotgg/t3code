import { useMessages, msg } from "gt-react";
import { lazy, Suspense, useEffect, useRef, useSyncExternalStore } from "react";

import { useTheme } from "../../hooks/useTheme";

import {
  getThemeDefinition,
  subscribeToCustomThemes,
  type ThemeAppearance,
  type ThemeDefinition,
} from "../../themePalette";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useThemeEditorStore } from "./themeEditorStore";

const ThemeEditorPanel = lazy(() =>
  import("./ThemeEditorPanel").then((module) => ({ default: module.ThemeEditorPanel })),
);

function useThemeDefinition(id: string | null | undefined) {
  return useSyncExternalStore(
    subscribeToCustomThemes,
    () => (id ? (getThemeDefinition(id) ?? null) : null),
    () => null,
  );
}

export function ThemeEditorHost() {
  const m = useMessages();
  const session = useThemeEditorStore((store) => store.session);
  const closeThemeEditor = useThemeEditorStore((store) => store.closeThemeEditor);
  const { theme, setTheme, setThemeHalf, themeHalves, refreshTheme } = useTheme();
  const editingTheme = useThemeDefinition(session?.editingThemeId);
  const seedTheme = useThemeDefinition(session?.seedThemeId);
  const previousSession = useRef(session);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the browser drops focus to the body only once the panel has left the DOM
  useEffect(() => {
    const closedSession = previousSession.current;
    previousSession.current = session;
    // Focus that is not on the body belongs to whatever else closed the editor.
    if (session || document.activeElement !== document.body) return;
    closedSession?.opener?.focus({ preventScroll: true });
  }, [session]);

  const handleSaved = (
    savedTheme: ThemeDefinition,
    { created, mergedAppearance }: { created: boolean; mergedAppearance?: ThemeAppearance },
  ) => {
    if (mergedAppearance) {
      if (!setTheme(savedTheme.id)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not save your theme")),
            description: m(msg("Browser storage is unavailable, so the change was not kept.")),
          }),
        );
        return false;
      }
      return true;
    }
    if (!created) {
      // Reapply the palette without setTheme, which would clear a mix containing the edited theme.
      const wasActive =
        getThemeDefinition(theme)?.id === savedTheme.id ||
        themeHalves?.light === savedTheme.id ||
        themeHalves?.dark === savedTheme.id;
      if (wasActive) refreshTheme();
      return true;
    }

    if (!setThemeHalf(savedTheme.appearance, savedTheme.id)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not save your theme")),
          description: m(msg("Browser storage is unavailable, so the change was not kept.")),
        }),
      );
      return false;
    }
    return true;
  };

  if (!session) return null;

  return (
    <Suspense fallback={null}>
      <ThemeEditorPanel
        editingTheme={editingTheme}
        initialAppearance={session.initialAppearance}
        key={session.id}
        onOpenChange={(open) => {
          if (!open) closeThemeEditor();
        }}
        onSaved={handleSaved}
        open
        restoreTheme={refreshTheme}
        seedName={session.seedName ?? undefined}
        seedTheme={seedTheme}
      />
    </Suspense>
  );
}
