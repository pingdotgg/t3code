import {
  ChevronDownIcon,
  CopyIcon,
  MoonIcon,
  MoreVertical,
  PenLineIcon,
  SunIcon,
  Trash2Icon,
  UploadIcon,
} from "lucide-react";
import { useState } from "react";
import { useEnvironmentThemeDefinitions } from "../../hooks/useEnvironmentTheme";
import { readThemeHalvesRaw } from "../../hooks/useTheme";
import { cn } from "../../lib/utils";
import { textDirection } from "../../textDirection";
import { HORIZON_PLANET_THEME, HORIZON_PIXEL_THEME, HORIZON_THEME } from "../../horizonTheme";
import {
  DEFAULT_THEME_ID,
  getThemeDefinition,
  singleAppearanceOf,
  getThemeModes,
  removeCustomThemes,
  serializeThemeFile,
  type ThemeAppearance,
  type ThemeDefinition,
  type ThemeHalves,
  T3_CHAT_THEME,
  EMBER_THEME,
  GROVE_THEME,
  IRIS_THEME,
  OCEAN_THEME,
} from "../../themePalette";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ThemeImportDialog } from "./ThemeImportDialog";
import { useThemeEditorStore } from "./themeEditorStore";
import {
  STANDARD_THEME_CARDS,
  getThemeCardDefinition,
  previewColorsOf,
  ThemePreviewCircle,
  type ThemeCardDefinition,
  type ThemeMode,
} from "./ThemePreviewCircles";
import { ThemeWireframe } from "./ThemeWireframe";
import { T, useGT, plural, part } from "gt-react";

const HORIZON_THEMES = [HORIZON_THEME, HORIZON_PLANET_THEME, HORIZON_PIXEL_THEME];

const MAINTAINER_THEMES: ReadonlyArray<ThemeDefinition> = [
  T3_CHAT_THEME,
  GROVE_THEME,
  OCEAN_THEME,
  EMBER_THEME,
  IRIS_THEME,
];

const APPEARANCES = ["light", "dark"] as const;

/** The theme each appearance uses. Null is the standard T3 Code theme. */
function themeOwners(theme: string, halves: ThemeHalves | null) {
  const base = getThemeDefinition(theme)?.id ?? null;
  return { light: halves?.light ?? base, dark: halves?.dark ?? base };
}

type ThemeOwners = ReturnType<typeof themeOwners>;

function cardOf(themeId: string | null): ThemeCardDefinition {
  const definition = themeId === null ? undefined : getThemeDefinition(themeId);
  return definition ? getThemeCardDefinition(definition) : STANDARD_THEME_CARDS[0]!;
}

function useNotifyThemeSaveFailure() {
  const gt = useGT();
  return () => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Couldn’t save theme selection`,
        description: gt`Try again.`,
      }),
    );
  };
}

function collectionVariantLabels(themes: ReadonlyArray<ThemeDefinition>): ReadonlyArray<string> {
  if (themes.length === 0) return [];
  const words = themes.map((theme) => theme.label.trim().split(/\s+/));
  const firstWords = words[0]!;
  const sharedWordCount = firstWords.findIndex((word, index) =>
    words.some((labelWords) => labelWords[index]?.toLocaleLowerCase() !== word.toLocaleLowerCase()),
  );
  const prefixLength = sharedWordCount === -1 ? firstWords.length - 1 : sharedWordCount;

  return themes.map((theme, index) => {
    const shortLabel = words[index]?.slice(Math.max(0, prefixLength)).join(" ").trim();
    return shortLabel || theme.label;
  });
}

function downloadThemeFile(filename: string, contents: string): void {
  const url = URL.createObjectURL(new Blob([contents], { type: "application/json" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  // Delay revocation so browsers can open the download stream.
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/** System, light or dark, each drawn with the themes in use. */
export function ColorSchemePicker({
  mode: activeMode,
  onModeChange,
  theme,
  themeHalves,
}: {
  mode: ThemeMode;
  onModeChange: (mode: ThemeMode) => boolean;
  theme: string;
  themeHalves: ThemeHalves | null;
}) {
  const gt = useGT();
  const notifyThemeSaveFailure = useNotifyThemeSaveFailure();
  const owners = themeOwners(theme, themeHalves);
  const colorsFor = (appearance: ThemeAppearance) => {
    const card = cardOf(owners[appearance]);
    return previewColorsOf(card, appearance) ?? card.previews[0]!.colors;
  };
  return (
    <div
      aria-label={gt`Color scheme`}
      className="grid w-full grid-cols-3 gap-2 @lg/settings-page:gap-3"
      role="group"
    >
      {(["system", "light", "dark"] as const).map((mode) => {
        const isActive = activeMode === mode;
        return (
          <button
            aria-label={
              mode === "system"
                ? gt`Follow the system appearance`
                : mode === "light"
                  ? gt`Use light mode`
                  : gt`Use dark mode`
            }
            aria-pressed={isActive}
            className={cn(
              "flex min-w-0 cursor-pointer flex-col gap-2 rounded-lg border p-2 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              isActive
                ? "border-foreground/50 bg-foreground/[0.04] forced-colors:bg-[Highlight]"
                : "border-foreground/10 hover:bg-foreground/[0.03]",
            )}
            key={mode}
            onClick={() => {
              if (!onModeChange(mode)) notifyThemeSaveFailure();
            }}
            type="button"
          >
            <ThemeWireframe
              className="h-20 @lg/settings-page:h-32"
              panes={
                mode === "system"
                  ? [
                      { clip: "left", colors: colorsFor("light") },
                      { clip: "right", colors: colorsFor("dark") },
                    ]
                  : [{ colors: colorsFor(mode) }]
              }
            />
            <span
              className={cn(
                "truncate text-center text-sm font-medium",
                isActive ? "text-foreground" : "text-muted-foreground",
              )}
            >
              {mode === "system" ? gt`System` : mode === "light" ? gt`Light` : gt`Dark`}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** One theme inside a card. Null is the standard T3 Code theme. */
type ThemeVariant = {
  readonly id: string | null;
  readonly label: string;
  readonly previews: ThemeCardDefinition["previews"];
};

const previewClassName = (isMarked: boolean) =>
  cn(
    "relative block aspect-square w-full min-w-0 cursor-pointer rounded-full outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
    isMarked && "ring-2 ring-foreground/60",
  );

const PREVIEW_BADGE_CLASS_NAME =
  "pointer-events-none absolute end-0 bottom-0 flex size-4.5 items-center justify-center rounded-full border border-border bg-background text-foreground [&>svg]:size-3";

/** The light or dark side of a card: picks it, or offers the variants when there are several. */
function ThemeSidePicker({
  appearance,
  variants,
  owner,
  wholeThemeInUse,
  onPick,
}: {
  appearance: ThemeAppearance;
  variants: ReadonlyArray<ThemeVariant>;
  owner: string | null;
  /** The card already marks itself, so its sides carry no mark of their own. */
  wholeThemeInUse: boolean;
  onPick: (themeId: string | null) => void;
}) {
  const gt = useGT();
  const options = variants.flatMap((variant) => {
    const preview = variant.previews.find((candidate) => candidate.mode === appearance);
    return preview ? [{ ...variant, preview }] : [];
  });
  const picked = options.find((option) => option.id === owner);
  const shown = picked ?? options[0];
  if (!shown) return null;
  const isMarked = picked !== undefined && !wholeThemeInUse;
  const preview = (
    <ThemePreviewCircle
      colors={shown.preview.colors}
      mode={appearance}
      planet={shown.preview.planet}
      className="size-full"
    />
  );

  if (options.length === 1) {
    return (
      <SharedTooltipTrigger
        render={
          <button
            aria-label={
              appearance === "light"
                ? gt`Use ${{ label: shown.label }} light mode`
                : gt`Use ${{ label: shown.label }} dark mode`
            }
            aria-pressed={picked !== undefined}
            className={previewClassName(isMarked)}
            onClick={() => onPick(shown.id)}
            type="button"
          >
            {preview}
            {isMarked ? (
              <span aria-hidden className={PREVIEW_BADGE_CLASS_NAME}>
                {appearance === "light" ? <SunIcon /> : <MoonIcon />}
              </span>
            ) : null}
          </button>
        }
        label={appearance === "light" ? gt`Use for light mode only` : gt`Use for dark mode only`}
      />
    );
  }

  return (
    <Menu>
      <MenuTrigger
        aria-label={
          appearance === "light"
            ? gt`Choose light variant, ${{ length: options.length }} options, currently ${{ label: shown.label }}`
            : gt`Choose dark variant, ${{ length: options.length }} options, currently ${{ label: shown.label }}`
        }
        render={<button type="button" className={previewClassName(isMarked)} />}
      >
        {preview}
        <span aria-hidden className={PREVIEW_BADGE_CLASS_NAME}>
          <ChevronDownIcon />
        </span>
      </MenuTrigger>
      <MenuPopup align="center">
        <MenuRadioGroup
          value={picked?.id ?? null}
          onValueChange={(themeId: string | null) => onPick(themeId)}
        >
          {options.map((option) => (
            <MenuRadioItem closeOnClick key={option.id} value={option.id}>
              <span className="flex min-w-0 items-center gap-2">
                <ThemePreviewCircle
                  className="size-5 border-0"
                  colors={option.preview.colors}
                  mode={appearance}
                  planet={option.preview.planet}
                />
                <span dir="auto" className="truncate">
                  {option.label}
                </span>
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

function ThemeCard({
  id,
  name,
  variants,
  owners,
  onUse,
  onPick,
  onDuplicate,
  onEdit,
  onExport,
  onRemove,
}: {
  id: string;
  name: string;
  variants: ReadonlyArray<ThemeVariant>;
  owners: ThemeOwners;
  onUse: () => void;
  onPick: (appearance: ThemeAppearance, themeId: string | null) => void;
  onDuplicate: () => void;
  onEdit?: () => void;
  onExport?: () => void;
  onRemove?: () => void;
}) {
  const gt = useGT();
  const appearances = APPEARANCES.filter((appearance) =>
    variants.some((variant) => variant.previews.some((preview) => preview.mode === appearance)),
  );
  const isActive = appearances.every((appearance) =>
    variants.some((variant) => variant.id === owners[appearance]),
  );
  return (
    <div
      className={cn(
        "relative flex min-w-0 flex-col rounded-lg border transition-colors",
        isActive
          ? "border-foreground/50 bg-foreground/[0.04]"
          : "border-foreground/10 hover:bg-foreground/[0.03]",
      )}
      data-theme-library-card={id}
    >
      <div className="flex justify-center gap-2 px-2 pt-4 pb-1">
        {appearances.map((appearance) => (
          <div className="relative z-10 min-w-0 max-w-14 flex-1" key={appearance}>
            <ThemeSidePicker
              appearance={appearance}
              onPick={(themeId) => onPick(appearance, themeId)}
              owner={owners[appearance]}
              variants={variants}
              wholeThemeInUse={isActive}
            />
          </div>
        ))}
      </div>
      <div className="flex items-center gap-1 py-1.5 ps-3 pe-1.5">
        <SharedTooltipTrigger
          render={
            <button
              aria-label={
                isActive
                  ? gt`Use ${{ label: name }} theme, currently active`
                  : gt`Use ${{ label: name }} theme`
              }
              aria-pressed={isActive}
              className="min-w-0 flex-1 cursor-pointer truncate text-start text-sm font-medium text-foreground outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
              dir={textDirection(name)}
              onClick={onUse}
              type="button"
            >
              {name}
            </button>
          }
          label={
            appearances.length > 1
              ? gt`Use for both light and dark`
              : appearances[0] === "light"
                ? gt`Use for light mode only`
                : gt`Use for dark mode only`
          }
        />
        <div className="relative z-10 flex shrink-0">
          <Menu>
            <MenuTrigger
              render={
                <Button
                  aria-label={gt`More actions for ${{ name }}`}
                  size="icon-sm"
                  variant="ghost-muted"
                />
              }
            >
              <MoreVertical />
            </MenuTrigger>
            <MenuPopup align="end">
              {onEdit ? (
                <MenuItem onClick={onEdit}>
                  <PenLineIcon />
                  <T>Edit</T>
                </MenuItem>
              ) : null}
              <MenuItem onClick={onDuplicate}>
                <CopyIcon />
                <T>Duplicate</T>
              </MenuItem>
              {onExport ? (
                <MenuItem onClick={onExport}>
                  <UploadIcon />
                  <T>Export</T>
                </MenuItem>
              ) : null}
              {onRemove ? (
                <>
                  <MenuSeparator />
                  <MenuItem variant="destructive" onClick={onRemove}>
                    <Trash2Icon />
                    {variants.length > 1 ? gt`Remove variants…` : gt`Remove…`}
                  </MenuItem>
                </>
              ) : null}
            </MenuPopup>
          </Menu>
        </div>
      </div>
    </div>
  );
}

export function ThemeLibrary({
  theme,
  setTheme,
  appearanceMode,
  customThemes,
  initialAppearance,
  refreshTheme,
  isImportOpen,
  onImportOpenChange,
  themeHalves,
  setThemeHalf,
}: {
  theme: string;
  setTheme: (theme: string) => boolean;
  appearanceMode: ThemeMode;
  customThemes: ReadonlyArray<ThemeDefinition>;
  initialAppearance: ThemeAppearance;
  refreshTheme: () => void;
  isImportOpen: boolean;
  onImportOpenChange: (open: boolean) => void;
  themeHalves: ThemeHalves | null;
  setThemeHalf: (appearance: ThemeAppearance, themeId: string | null) => boolean;
}) {
  const gt = useGT();
  const openThemeEditor = useThemeEditorStore((store) => store.openThemeEditor);
  const environmentThemes = useEnvironmentThemeDefinitions();
  const [removal, setRemoval] = useState<{
    name: string;
    themes: ReadonlyArray<ThemeDefinition>;
  } | null>(null);
  const [isRemovalOpen, setIsRemovalOpen] = useState(false);
  const [themeIdsToRemove, setThemeIdsToRemove] = useState<ReadonlyArray<string>>([]);
  const removalThemes = removal?.themes ?? [];
  const removesVariants = removalThemes.length > 1;

  const notifyThemeSaveFailure = useNotifyThemeSaveFailure();

  const notifyThemeRemovalFailure = () => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Couldn’t remove theme`,
        description: gt`Try again.`,
      }),
    );
  };

  const persistTheme = (nextTheme: string) => {
    const didSave = setTheme(nextTheme);
    if (!didSave) notifyThemeSaveFailure();
    return didSave;
  };

  const handleConfirmRemoveTheme = () => {
    const removedIds = new Set(themeIdsToRemove);
    if (removedIds.size === 0) return;
    const removesBase = removedIds.has(getThemeDefinition(theme)?.id ?? "");
    // Read raw halves before persistTheme clears them; themeHalves omits published themes not yet streamed
    // in.
    const storedHalves = readThemeHalvesRaw();
    if (removesBase && !persistTheme(DEFAULT_THEME_ID)) {
      return;
    }
    for (const appearance of ["light", "dark"] as const) {
      const half = storedHalves[appearance];
      if (half === undefined) continue;
      const next = half && removedIds.has(half) ? null : removesBase ? half : undefined;
      if (next !== undefined && !setThemeHalf(appearance, next)) {
        notifyThemeRemovalFailure();
        return;
      }
    }
    try {
      removeCustomThemes([...removedIds]);
    } catch {
      notifyThemeRemovalFailure();
      return;
    }
    setIsRemovalOpen(false);
  };

  const owners = themeOwners(theme, themeHalves);
  const baseCardId = getThemeDefinition(theme)?.id ?? null;

  const assignHalf = (appearance: ThemeAppearance, cardId: string | null) => {
    const otherAppearance = appearance === "light" ? "dark" : "light";
    // To restore one default appearance, move the themed base to the opposite explicit half.
    if (cardId === null && baseCardId !== null) {
      // Read raw before persistTheme clears the mix; unstreamed published halves must not fall back to the
      // base.
      const otherOwner = readThemeHalvesRaw()[otherAppearance] ?? baseCardId;
      if (!persistTheme(appearanceMode === "system" ? "system" : appearanceMode)) return;
      if (!setThemeHalf(otherAppearance, otherOwner)) {
        setTheme(theme);
        notifyThemeSaveFailure();
      }
      return;
    }
    if (!setThemeHalf(appearance, cardId)) {
      notifyThemeSaveFailure();
    }
  };

  const customThemeCollections = [
    ...customThemes
      .reduce((groups, customTheme) => {
        const groupId = customTheme.collection
          ? `collection:${customTheme.collection.id}`
          : `theme:${customTheme.id}`;
        const group = groups.get(groupId);
        if (group) group.push(customTheme);
        else groups.set(groupId, [customTheme]);
        return groups;
      }, new Map<string, ThemeDefinition[]>())
      .entries(),
  ];

  const applyTheme = (definition: ThemeDefinition) => {
    const only = singleAppearanceOf(definition);
    if (only === null) persistTheme(definition.id);
    else assignHalf(only, definition.id);
  };

  const duplicate = (label: string, themeId: string | null) =>
    openThemeEditor({
      editingThemeId: null,
      seedThemeId: themeId,
      seedName: gt`${{ label }} copy`,
      initialAppearance,
    });

  const renderThemes = (
    key: string,
    themes: ReadonlyArray<ThemeDefinition>,
    { custom = false }: { custom?: boolean } = {},
  ) => {
    // The menu acts on the variant in use, so what it edits is what is on screen.
    const current =
      themes.find((candidate) => candidate.id === owners[initialAppearance]) ??
      themes.find((candidate) => candidate.id === owners.light || candidate.id === owners.dark) ??
      themes[0];
    if (!current) return null;
    const labels = collectionVariantLabels(themes);
    const name = themes.length > 1 ? (current.collection?.label ?? current.label) : current.label;
    return (
      <ThemeCard
        id={key}
        key={key}
        name={name}
        onDuplicate={() => duplicate(current.label, current.id)}
        onPick={assignHalf}
        onUse={() => {
          if (themes.length === 1) {
            applyTheme(current);
            return;
          }
          for (const appearance of APPEARANCES) {
            const first = themes.find((candidate) => getThemeModes(candidate).includes(appearance));
            if (first) assignHalf(appearance, first.id);
          }
        }}
        owners={owners}
        variants={themes.map((variant, index) => ({
          id: variant.id,
          label: themes.length > 1 ? (labels[index] ?? variant.label) : variant.label,
          previews: getThemeCardDefinition(variant).previews,
        }))}
        {...(custom
          ? {
              onEdit: () =>
                openThemeEditor({
                  editingThemeId: current.id,
                  seedThemeId: null,
                  seedName: null,
                  initialAppearance,
                }),
              onExport: () => downloadThemeFile(`${current.id}.json`, serializeThemeFile(current)),
              onRemove: () => {
                setRemoval({ name, themes });
                setThemeIdsToRemove(themes.length > 1 ? [] : [current.id]);
                setIsRemovalOpen(true);
              },
            }
          : {})}
      />
    );
  };

  return (
    <>
      <div className="grid w-full grid-cols-2 gap-2 @2xl/settings-page:grid-cols-4">
        {STANDARD_THEME_CARDS.map((standard) => (
          <ThemeCard
            id={standard.id}
            key={standard.id}
            name={standard.label}
            onDuplicate={() => duplicate(standard.label, null)}
            onPick={assignHalf}
            onUse={() => persistTheme(appearanceMode)}
            owners={owners}
            variants={[{ id: null, label: standard.label, previews: standard.previews }]}
          />
        ))}
        {renderThemes("horizon", HORIZON_THEMES)}
        {MAINTAINER_THEMES.map((maintainer) => renderThemes(maintainer.id, [maintainer]))}
        {environmentThemes
          // Saved themes win id resolution; show only their card to avoid duplicate keys.
          .filter(({ id }) => !customThemes.some((customTheme) => customTheme.id === id))
          .map((environmentTheme) => renderThemes(environmentTheme.id, [environmentTheme]))}
        {customThemeCollections.map(([key, themes]) => renderThemes(key, themes, { custom: true }))}
      </div>
      <ThemeImportDialog
        onCreate={() =>
          openThemeEditor({
            editingThemeId: null,
            seedThemeId: getThemeDefinition(owners[initialAppearance] ?? "")?.id ?? null,
            seedName: null,
            initialAppearance,
          })
        }
        onImportedMany={(importedThemes, { updated }) => {
          if (updated) refreshTheme();
          const title = updated
            ? gt`${plural(
                { count: importedThemes.length },
                {
                  "=1": part`${{ label: importedThemes[0]!.label }} updated`,
                  other: part`${{ count: importedThemes.length }} themes updated`,
                },
              )}`
            : gt`${plural(
                { count: importedThemes.length },
                {
                  "=1": part`${{ label: importedThemes[0]!.label }} added`,
                  other: part`${{ count: importedThemes.length }} themes added`,
                },
              )}`;
          toastManager.add(
            stackedThreadToast({
              type: "success",
              title,
              description: importedThemes.map((imported) => imported.label).join(", "),
            }),
          );
        }}
        onImported={(importedTheme) => {
          const modes = getThemeModes(importedTheme);
          if (modes.length === 1) {
            assignHalf(modes[0]!, importedTheme.id);
            toastManager.add(
              stackedThreadToast({
                type: "success",
                title: gt`${{ label: importedTheme.label }} added`,
                description:
                  modes[0] === "light"
                    ? gt`It’s now your light theme.`
                    : gt`It’s now your dark theme.`,
              }),
            );
            return true;
          }
          if (!persistTheme(importedTheme.id)) return false;
          toastManager.add(
            stackedThreadToast({
              type: "success",
              title: gt`${{ label: importedTheme.label }} added`,
              description: gt`It’s now active.`,
            }),
          );
          return true;
        }}
        onOpenChange={onImportOpenChange}
        open={isImportOpen}
      />
      <AlertDialog open={isRemovalOpen} onOpenChange={setIsRemovalOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {removesVariants
                ? gt`Remove variants of “${{ name: removal?.name }}”?`
                : gt`Remove “${{ label: removal?.name }}”?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {removesVariants
                ? gt`Pick the ones to remove. Adding the theme again brings them back.`
                : gt`To get it back later, export it first.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {removesVariants ? (
            <div className="max-h-72 divide-y divide-border/60 overflow-y-auto px-6 pb-4">
              {removalThemes.map((customTheme) => (
                <label
                  className="flex min-h-12 cursor-pointer items-center gap-3 py-2"
                  key={customTheme.id}
                >
                  <Checkbox
                    checked={themeIdsToRemove.includes(customTheme.id)}
                    onCheckedChange={(checked) =>
                      setThemeIdsToRemove((current) =>
                        checked
                          ? [...current, customTheme.id]
                          : current.filter((themeId) => themeId !== customTheme.id),
                      )
                    }
                  />
                  <span dir="auto" className="min-w-0 flex-1 truncate text-sm">
                    {customTheme.label}
                  </span>
                  <span className="flex shrink-0 gap-1">
                    {getThemeCardDefinition(customTheme).previews.map((preview) => (
                      <ThemePreviewCircle
                        className="size-6 border-0"
                        colors={preview.colors}
                        key={preview.mode}
                        mode={preview.mode}
                        planet={preview.planet}
                      />
                    ))}
                  </span>
                </label>
              ))}
            </div>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="ghost" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              disabled={themeIdsToRemove.length === 0}
              variant="destructive"
              onClick={handleConfirmRemoveTheme}
            >
              {removesVariants
                ? themeIdsToRemove.length > 0
                  ? gt`Remove selected (${{ count: themeIdsToRemove.length }})`
                  : gt`Remove selected`
                : gt`Remove theme`}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
