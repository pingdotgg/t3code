import { BUILT_IN_THEMES } from "@t3tools/shared/themePalettes";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { CheckIcon } from "lucide-react";

import { useCustomThemes } from "../../../hooks/useCustomThemes";
import { useTheme } from "../../../hooks/useTheme";
import { cn } from "../../../lib/utils";
import { getThemeDefinition, type ThemeDefinition } from "../../../themePalette";
import {
  STANDARD_THEME_CARDS,
  getThemeCardDefinition,
  previewColorsOf,
  type ThemeCardDefinition,
} from "../../settings/ThemePreviewCircles";
import { ThemeWireframe } from "../../settings/ThemeWireframe";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { ExploreNotice, ExploreSection } from "./ExploreKit";

function ThemeCard({
  card,
  appearance,
  active,
  onUse,
}: {
  card: ThemeCardDefinition;
  appearance: "light" | "dark";
  active: boolean;
  onUse: () => void;
}) {
  const colors = previewColorsOf(card, appearance) ?? card.previews[0]!.colors;
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onUse}
      className="group flex flex-col items-center gap-2 rounded-lg text-left outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
    >
      <span
        className={cn(
          "block w-full rounded-lg p-0.5 transition-colors",
          active ? "bg-primary" : "group-hover:bg-border",
        )}
      >
        <ThemeWireframe className="h-20" panes={[{ colors }]} />
      </span>
      <span
        className={cn(
          "flex items-center gap-1 text-ui",
          active ? "font-medium text-foreground" : "text-muted-foreground",
        )}
      >
        {active ? <CheckIcon className="size-3.5 text-primary" /> : null}
        {card.label}
      </span>
    </button>
  );
}

/** Built-in and saved themes, applied through the same setter Settings → Appearance uses. */
export function ThemesTab({ query }: { query: string }) {
  const gt = useGT();
  const { theme, setTheme, appearanceMode, resolvedTheme, themeHalves } = useTheme();
  const customThemes = useCustomThemes();
  // The theme that owns the appearance on screen: a picked half, else the whole theme.
  const activeId = themeHalves?.[resolvedTheme] ?? getThemeDefinition(theme)?.id ?? null;

  const use = (next: string) => {
    if (!setTheme(next)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Couldn’t save theme selection`,
          description: gt`Try again.`,
        }),
      );
    }
  };
  const normalizedQuery = query.trim().toLowerCase();
  const matches = (label: string) =>
    normalizedQuery === "" || label.toLowerCase().includes(normalizedQuery);

  const standard = STANDARD_THEME_CARDS.filter((card) => matches(card.label));
  const builtIn = BUILT_IN_THEMES.filter((definition) => matches(definition.label));
  const saved = customThemes.filter((definition) => matches(definition.label));
  const grid = (definitions: ReadonlyArray<ThemeDefinition>) => (
    <div className="grid grid-cols-2 gap-x-4 gap-y-5 sm:grid-cols-4">
      {definitions.map((definition) => (
        <ThemeCard
          key={definition.id}
          card={getThemeCardDefinition(definition)}
          appearance={resolvedTheme}
          active={activeId === definition.id}
          onUse={() => use(definition.id)}
        />
      ))}
    </div>
  );

  if (standard.length + builtIn.length + saved.length === 0) {
    return <ExploreNotice>{gt`No themes match`}</ExploreNotice>;
  }

  return (
    <>
      <ExploreSection
        title={gt`Built-in`}
        count={standard.length + builtIn.length}
        action={
          <Link
            to="/settings/appearance"
            className="rounded-md px-1.5 py-1 text-xs font-medium text-muted-foreground hover:text-foreground"
          >
            <T>Appearance settings</T>
          </Link>
        }
      >
        <div className="grid grid-cols-2 gap-x-4 gap-y-5 sm:grid-cols-4">
          {standard.map((card) => (
            <ThemeCard
              key={card.id}
              card={card}
              appearance={resolvedTheme}
              active={activeId === null}
              onUse={() => use(appearanceMode === "system" ? "system" : appearanceMode)}
            />
          ))}
          {builtIn.map((definition) => (
            <ThemeCard
              key={definition.id}
              card={getThemeCardDefinition(definition)}
              appearance={resolvedTheme}
              active={activeId === definition.id}
              onUse={() => use(definition.id)}
            />
          ))}
        </div>
      </ExploreSection>
      {saved.length > 0 ? (
        <ExploreSection title={gt`Your themes`} count={saved.length}>
          {grid(saved)}
        </ExploreSection>
      ) : null}
    </>
  );
}
