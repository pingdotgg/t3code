import { textDirection } from "@t3tools/shared/textDirection";
import type * as View from "effect/ui/View";
import * as Mount from "effect/ui/Mount";
import { msg, part, plural } from "gt-i18n";
import { MousePointer2, X } from "lucide";
import { asText } from "../../i18n/messages.ts";
import type { Marked } from "@t3tools/client-runtime/errors";
import type { M } from "gt-i18n";
import {
  ChatWidth,
  CodeFontSize,
  DEFAULT_CLIENT_SETTINGS,
  EffortDisplay,
  EnvironmentIdentificationMode,
  HtmlPreviewWidth,
  InterfaceFontSize,
  MAX_APPEARANCE_CONTRAST,
  MAX_CODE_FONT_SIZE,
  MAX_GLASS_OPACITY,
  MAX_INTERFACE_FONT_SIZE,
  MAX_PANEL_ANIMATION_DURATION_MS,
  MAX_PROMPT_FONT_SIZE,
  MAX_TERMINAL_FONT_SIZE,
  MIN_APPEARANCE_CONTRAST,
  MIN_CODE_FONT_SIZE,
  MIN_GLASS_OPACITY,
  MIN_INTERFACE_FONT_SIZE,
  MIN_PANEL_ANIMATION_DURATION_MS,
  MIN_PROMPT_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  PromptFontSize,
  TerminalFontSize,
  type ClientSettings,
} from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";

import {
  THEME_COLOR_ROLES,
  type ThemeAppearance,
  type ThemeColorRole,
  type ThemeColors,
} from "@t3tools/shared/themePalettes";
import {
  STANDARD_THEME_PREVIEW_COLORS,
  THEME_PREVIEW_RENDER_SPECS,
} from "@t3tools/shared/themePreview";

import { Icons } from "../Icons.ts";
import { isElectron } from "../../lib/desktop.ts";
import {
  CoreFormMessage,
  resolveCopy,
  makeCoreSettingsForm,
  setAppearanceMode,
  setClient,
  setDevice,
  setFold,
  setTheme,
  themeEditorLock,
  toggleFold,
  type CoreFormContext,
  type CoreFormH,
  type CoreThemeDialog,
  type FontFamilyKey,
} from "./CoreSettingsForm.ts";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { fontDefaultFamilies } from "../../domain/settings/CoreAppearance.ts";
import { FontFamilyPicker } from "./FontFamilyPicker.ts";

/** Code and terminal need a fixed-width font (apps/web's requireMonospace). */
const FONT_REQUIRES_MONOSPACE: Readonly<Record<FontFamilyKey, boolean>> = {
  fontFamilySans: false,
  fontFamilyCode: true,
  fontFamilyComposer: false,
  fontFamilyTerminal: true,
};
import { CodeFontPreview, PromptFontPreview, TerminalFontPreview } from "./CoreFontPreviews.ts";
import { CoreIcon } from "./CoreSettingsIcons.ts";
import { settingTitle } from "./CoreSettingsSearch.ts";
import { SettingsSelect } from "./DataSelect.ts";
import {
  findTheme,
  resolveCoreTheme,
  serializeThemeFile,
  standardColors,
  themeColorsFor,
  themeDefinitions,
  themeMergeTarget,
  themeModes,
  themeRolesMatching,
  type CoreAppearanceMode,
  type CoreThemeDefinition,
  type CoreThemeHalves,
  type CoreThemeState,
  type CoreThemeStatePatch,
} from "../../domain/settings/CoreThemes.ts";
import {
  Alert,
  Button,
  buttonClass,
  Dialog,
  Input,
  LucideIcon,
  Menu,
  Settings,
  Skeleton,
  Slider,
  Switch,
  Tooltip,
} from "../../ui/index.ts";
import { ThemeJsonEditor } from "./CoreThemeJsonEditor.ts";
import { ThemeSearch } from "./CoreThemeSearch.ts";
import { SidebarRowLayoutSettings } from "./SidebarRowLayoutSettings.ts";
import { ThemeColorPicker } from "./ThemeColorPicker.ts";
import {
  isThemeColorRole,
  themeEditorRoleLabel,
  themeRoleUsageRoles,
} from "./themeEditorFamilies.ts";
import {
  InspectThemeColors,
  RevealThemeColorRow,
  RestoreThemeEditorOpener,
  ShowThemeRoleUsage,
} from "./themeEditorInspect.ts";

// Port of apps/web/src/components/settings/AppearanceSettingsPanel.tsx, the theme library's mode
// tiles and theme cards (ThemeSettings.tsx), and TypographySettings.tsx.

const DEFAULTS = DEFAULT_CLIENT_SETTINGS;

const CHAT_WIDTH_LABELS: Record<ChatWidth, Marked> = {
  comfortable: msg("Comfortable"),
  wide: msg("Wide"),
  full: msg({ context: "chat width" })`Full`,
};
const HTML_PREVIEW_WIDTH_LABELS: Record<HtmlPreviewWidth, Marked> = {
  chat: msg({ context: "HTML preview width" })`Match chat`,
  wide: CHAT_WIDTH_LABELS.wide,
  full: CHAT_WIDTH_LABELS.full,
};
const EFFORT_DISPLAY_LABELS: Record<EffortDisplay, Marked> = {
  label: msg({ context: "show effort as a word" })`Word`,
  bars: msg({ context: "show effort as bars" })`Bars`,
};
// apps/web's lists name the default choice; their triggers show the plain label.
const DEFAULT_MENU_LABELS: Partial<Record<string, string>> = {
  comfortable: msg("Comfortable (default)"),
  chat: msg("Match chat (default)"),
  label: msg("Word (default)"),
};
const menuLabelOf = (m: M, value: string) => {
  const label = DEFAULT_MENU_LABELS[value];
  return label === undefined ? undefined : m(label);
};
const ENVIRONMENT_IDENTIFICATION_LABELS: Record<EnvironmentIdentificationMode, string> = {
  artwork: msg("Artwork"),
  "nightly-artwork": msg("Nightly artwork"),
  "dev-artwork": msg("Dev artwork"),
  pill: msg("Version pill"),
  none: msg("None"),
};

export const THREAD_DETAILS_ITEMS = [
  { id: "environment", label: msg("Environment"), defaultVisible: true },
  { id: "workspace", label: msg("Local checkout or worktree"), defaultVisible: true },
  { id: "openIn", label: msg("Open in editor"), defaultVisible: true },
  { id: "scripts", label: msg("Project scripts"), defaultVisible: true },
  { id: "branch", label: msg("Branch and pull request"), defaultVisible: true },
  { id: "gitActions", label: msg("Git actions"), defaultVisible: false },
  { id: "repositories", label: msg("Repositories"), defaultVisible: true },
  {
    id: "changes",
    label: msg({ context: "thread details item: version control changes" })`Changes`,
    defaultVisible: true,
  },
  {
    id: "servers",
    label: msg({ context: "thread details item: running dev servers" })`Servers`,
    defaultVisible: true,
  },
  { id: "automations", label: msg("Automations"), defaultVisible: true },
  {
    id: "lineage",
    label: msg({ context: "thread details item: parent and child agents" })`Lineage`,
    defaultVisible: true,
  },
  { id: "sideChats", label: msg("Side chats"), defaultVisible: true },
  { id: "tasks", label: msg("Agent tasks"), defaultVisible: false },
  { id: "usage", label: msg("Usage limits"), defaultVisible: false },
  { id: "context", label: msg("Context window"), defaultVisible: false },
  {
    id: "machineLoad",
    label: msg({ context: "thread details item: CPU, memory and disk use" })`Machine load`,
    defaultVisible: false,
  },
] as const;

type ThreadDetailsItem = (typeof THREAD_DETAILS_ITEMS)[number];

// Items split out of an older one start as that one was set, until changed here.
const SPLIT_FROM = { repositories: "gitActions", workspace: "environment" } as const;

function threadDetailsDefault(item: ThreadDetailsItem, settings: ClientSettings): boolean {
  if (item.id === "usage" || item.id === "context") return settings.threadDetailsUsageEnabled;
  if (item.id === "repositories" || item.id === "workspace")
    return settings.threadDetailsItems[SPLIT_FROM[item.id]] ?? true;
  return item.defaultVisible;
}

function threadDetailsVisible(item: ThreadDetailsItem, settings: ClientSettings): boolean {
  return settings.threadDetailsItems[item.id] ?? threadDetailsDefault(item, settings);
}

/** Stores only choices that differ from the default, as apps/web does. */
function setThreadDetailsItem(settings: ClientSettings, item: ThreadDetailsItem, visible: boolean) {
  const { [item.id]: _previous, ...rest } = settings.threadDetailsItems;
  const next =
    visible === threadDetailsDefault(item, settings) ? rest : { ...rest, [item.id]: visible };
  // Changing the older item would otherwise change the split one's default with it.
  const split =
    item.id === "gitActions" ? "repositories" : item.id === "environment" ? "workspace" : null;
  return split !== null && rest[split] === undefined
    ? { ...next, [split]: settings.threadDetailsItems[item.id] ?? true }
    : next;
}

const isChatWidth = Schema.is(ChatWidth);
const isHtmlPreviewWidth = Schema.is(HtmlPreviewWidth);
const isEffortDisplay = Schema.is(EffortDisplay);
const isEnvironmentIdentificationMode = Schema.is(EnvironmentIdentificationMode);
const isInterfaceFontSize = Schema.is(InterfaceFontSize);
const isPromptFontSize = Schema.is(PromptFontSize);
const isCodeFontSize = Schema.is(CodeFontSize);
const isTerminalFontSize = Schema.is(TerminalFontSize);

const WIREFRAME_LINE = "rgb(127 127 127 / 0.25)";
const WIREFRAME_CLIP = {
  left: "polygon(0 0, calc(50% - 1px) 0, calc(50% - 1px) 100%, 0 100%)",
  right: "polygon(calc(50% + 1px) 0, 100% 0, 100% 100%, calc(50% + 1px) 100%)",
} as const;
const WIREFRAME_DOTS = ["#34d399", null, "#fbbf24"] as const;

function ThemeWireframePane(h: CoreFormH, colors: ThemeColors, clip: "left" | "right" | undefined) {
  const line = WIREFRAME_LINE;
  const box = (className: string, style: Record<string, string>) =>
    h.span.class("absolute", className).style(style);
  return h.span
    .key(clip ?? "pane")
    .class("absolute inset-0")
    .style(clip === undefined ? {} : { clipPath: WIREFRAME_CLIP[clip] })
    .children(
      box("inset-0", { backgroundColor: colors.canvas }),
      box("inset-y-0 left-0 w-[22%]", {
        backgroundColor: colors.sidebar,
        boxShadow: `inset -1px 0 0 ${line}`,
      }),
      box("left-[3%] top-[8%] h-[8%] w-[16%] rounded-md", {
        backgroundColor: colors.surface,
        boxShadow: `inset 0 0 0 1px ${line}`,
      }),
      box("left-[3%] top-[22%] h-[7%] w-[16%] rounded-md", {
        backgroundColor: colors.accentSurface,
      }),
      box("left-[3%] top-[32%] h-[7%] w-[16%] rounded-md", {
        backgroundColor: colors.messageSurface,
        opacity: "0.7",
      }),
      box("left-[3%] top-[42%] h-[7%] w-[16%] rounded-md", {
        backgroundColor: colors.messageSurface,
        opacity: "0.5",
      }),
      box("right-[28%] top-[11%] h-[9%] w-[24%] rounded-lg", {
        backgroundColor: colors.messageSurface,
      }),
      box("left-[27%] top-[28%] h-[5%] w-[34%] rounded-sm", { backgroundColor: line }),
      box("left-[27%] top-[38%] h-[5%] w-[26%] rounded-sm", { backgroundColor: line }),
      box(
        "bottom-[8%] left-[26%] right-[6%] flex h-[15%] items-center justify-between rounded-md px-1",
        { backgroundColor: colors.surface, boxShadow: `inset 0 0 0 1px ${line}` },
      ).children(
        h.span
          .class("block h-[26%] w-[34%] rounded-full")
          .style({ backgroundColor: line, opacity: "0.7" }),
        h.span
          .class("block aspect-square h-[58%] rounded-full")
          .style({ backgroundColor: colors.messageAction }),
      ),
      box("right-[5%] top-[8%] h-[46%] w-[20%] rounded-lg", {
        backgroundColor: colors.surface,
        boxShadow: `inset 0 0 0 1px ${line}, 0 2px 5px rgb(0 0 0 / 0.14)`,
      }).children(
        WIREFRAME_DOTS.map((dot, row) =>
          h.span
            .key(String(row))
            .class("absolute left-[11%] right-[11%] flex items-center gap-1")
            .style({ top: `${10 + row * 30}%`, height: "20%" })
            .children(
              h.span
                .class("block aspect-square h-[26%] rounded-full")
                .style({ backgroundColor: dot ?? colors.messageAction, opacity: "0.55" }),
              h.span.class("block h-[30%] w-[52%] rounded-sm").style({ backgroundColor: line }),
            ),
        ),
      ),
    );
}

function ThemeWireframe(
  h: CoreFormH,
  panes: ReadonlyArray<{ readonly colors: ThemeColors; readonly clip?: "left" | "right" }>,
) {
  return h.span
    .attr("aria-hidden", "true")
    .class("relative block h-[8.75rem] w-full overflow-hidden rounded-lg border border-border/60")
    .children(panes.map((pane) => ThemeWireframePane(h, pane.colors, pane.clip)));
}

/** The standard card's swatch colors, as apps/web's STANDARD_THEME_CARDS. */
const STANDARD_PREVIEW_OVERRIDES: Record<ThemeAppearance, Partial<ThemeColors>> = {
  light: {
    sidebar: "#fafafa",
    surface: "#ffffff",
    accentSurface: "#f4f4f5",
    messageSurface: "#e4e4e7",
    ...STANDARD_THEME_PREVIEW_COLORS.light,
  },
  dark: {
    sidebar: "#0f0f10",
    surface: "#121212",
    accentSurface: "#27272a",
    messageSurface: "#27272a",
    ...STANDARD_THEME_PREVIEW_COLORS.dark,
  },
};

function previewColors(theme: CoreThemeDefinition | null, mode: ThemeAppearance): ThemeColors {
  return theme === null
    ? ({ ...standardColors(mode), ...STANDARD_PREVIEW_OVERRIDES[mode] } as ThemeColors)
    : (themeColorsFor(theme, mode) ?? standardColors(mode));
}

function previewCircleStyle(colors: ThemeColors, mode: ThemeAppearance) {
  const spec = THEME_PREVIEW_RENDER_SPECS[mode];
  const pct = (value: number) => `${value * 100}%`;
  const accentAt = `${pct(spec.accent.center[0])} ${pct(spec.accent.center[1])}`;
  const actionAt = `${pct(spec.action.center[0])} ${pct(spec.action.center[1])}`;
  return {
    backgroundColor: `color-mix(in oklab, ${colors.canvas} ${pct(spec.baseWeight)}, ${spec.baseTarget})`,
    backgroundImage: [
      `radial-gradient(circle at ${accentAt} in oklab, ${colors.accent} 0%, color-mix(in oklab, ${colors.accent} ${pct(spec.accent.middleOpacity)}, transparent) ${pct(spec.accent.middleOffset)}, transparent ${pct(spec.accent.endOffset)})`,
      `radial-gradient(circle at ${actionAt} in oklab, color-mix(in oklab, ${colors.messageAction} ${pct(spec.action.startOpacity)}, transparent) 0%, transparent ${pct(spec.action.endOffset)})`,
    ].join(", "),
    filter: `blur(${spec.blurAt56Px}px)`,
    transform: `scale(${spec.scale})`,
  };
}

function PreviewCircle(h: CoreFormH, colors: ThemeColors, mode: ThemeAppearance) {
  return h.span
    .attr("aria-hidden", "true")
    .class(
      "relative block size-14 shrink-0 overflow-hidden rounded-full border-2 border-background",
    )
    .style({
      boxShadow:
        mode === "dark"
          ? "inset 0 0 0 1px rgb(255 255 255 / 0.14), 0 1px 2px rgb(0 0 0 / 0.18)"
          : "inset 0 0 0 1px rgb(0 0 0 / 0.10), 0 1px 2px rgb(0 0 0 / 0.08)",
    })
    .children(
      h.span.class("absolute inset-0 rounded-full").style(previewCircleStyle(colors, mode)),
    );
}

const MODE_LABELS: Record<CoreAppearanceMode, string> = {
  system: msg("System"),
  light: msg("Light"),
  dark: msg("Dark"),
};
const MODE_ARIA: Record<CoreAppearanceMode, string> = {
  system: msg("Follow the system appearance"),
  light: msg("Use light mode"),
  dark: msg("Use dark mode"),
};

interface ThemeCard {
  /** Null for the standard T3 Code palette. */
  readonly id: string | null;
  readonly label: string;
  readonly theme: CoreThemeDefinition | null;
  readonly custom: boolean;
}

/** The theme a mode shows: its half when one is set, otherwise the chosen theme. */
function themeIdForMode(state: CoreThemeState, mode: ThemeAppearance): string | null {
  const half = state.halves[mode];
  if (half !== null && findTheme(state, half)) return half;
  const preferred = findTheme(state, state.preference);
  return preferred && themeColorsFor(preferred, mode) ? preferred.id : null;
}

/** Uses a theme for one appearance only, keeping what the other appearance shows. */
function pickHalf(
  state: CoreThemeState,
  themeId: string | null,
  mode: ThemeAppearance,
): CoreThemeStatePatch {
  const other: ThemeAppearance = mode === "light" ? "dark" : "light";
  const otherId = themeIdForMode(state, other);
  return {
    preference: "system",
    halves: { [mode]: themeId, [other]: otherId } as CoreThemeHalves,
  };
}

/** Uses a theme for both appearances; a one-appearance theme also pins the mode to it. */
function pickTheme(state: CoreThemeState, card: ThemeCard): CoreThemeStatePatch {
  const modes = themeModes(card.theme);
  const single = modes.length === 1 ? modes[0]! : null;
  return {
    preference: card.id ?? (state.appearanceMode === "system" ? "system" : state.appearanceMode),
    halves: { light: null, dark: null },
    ...(single && state.appearanceMode !== "system" ? { appearanceMode: single } : {}),
  };
}

function ThemeCardView(h: CoreFormH, m: M, state: CoreThemeState, card: ThemeCard) {
  const lightId = themeIdForMode(state, "light");
  const darkId = themeIdForMode(state, "dark");
  const activeModes = (["light", "dark"] as const).filter(
    (mode) => (mode === "light" ? lightId : darkId) === card.id,
  );
  const modes = themeModes(card.theme);
  const label = card.label;
  const action = (
    key: string,
    variant: "ghost" | "ghost-destructive",
    onPress: CoreFormMessage,
    ariaLabel: string,
    tooltip: string,
    icon: "copy" | "fileJson" | "pencil" | "trash",
  ) =>
    Button(h, { variant, size: "icon-xs", onPress })
      .key(key)
      .attr("aria-label", ariaLabel)
      .attr("title", tooltip)
      .children(
        icon === "pencil"
          ? Icons.pencil(h, 14)
          : icon === "trash"
            ? Icons.trash(h, 14)
            : CoreIcon(h, icon, 14),
      );
  return h.div
    .key(card.id ?? "standard")
    .attr("data-theme-library-card", card.id ?? "default")
    .attr(
      "title",
      m(
        modes.length > 1
          ? msg("Use for both light and dark")
          : modes[0] === "light"
            ? msg("Use for light mode only")
            : msg("Use for dark mode only"),
      ),
    )
    .class(
      "cursor-pointer overflow-hidden rounded-xl border border-border/70 bg-card/60 transition-colors hover:bg-accent/10",
    )
    .on("click", setTheme(pickTheme(state, card)))
    .children(
      h.div.class("flex min-h-16 items-center justify-center gap-2.5 px-3 pt-3").children(
        modes.map((mode) => {
          const picked = activeModes.includes(mode);
          return h.button
            .key(mode)
            .attr("type", "button")
            .attr(
              "aria-label",
              mode === "light"
                ? m(msg`Use ${{ label }} light mode`)
                : m(msg`Use ${{ label }} dark mode`),
            )
            .attr("aria-pressed", picked ? "true" : "false")
            .attr(
              "title",
              m(mode === "light" ? msg("Use for light mode only") : msg("Use for dark mode only")),
            )
            .class(
              "relative flex size-[68px] shrink-0 transform-gpu cursor-pointer items-center justify-center rounded-full p-1.5 outline-none transition-transform hover:scale-105 focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-5 focus-visible:outline-foreground/60",
              picked ? "hover:scale-100" : "",
            )
            .on("click", setTheme(pickHalf(state, card.id, mode)))
            .children(
              PreviewCircle(h, previewColors(card.theme, mode), mode),
              picked
                ? [
                    h.span
                      .key("ring")
                      .attr("aria-hidden", "true")
                      .class("pointer-events-none absolute inset-0 rounded-full")
                      .style({ boxShadow: "inset 0 0 0 2px var(--ring)" }),
                    h.span
                      .key("badge")
                      .attr("aria-hidden", "true")
                      .class(
                        "pointer-events-none absolute bottom-0.5 right-0.5 flex size-5 items-center justify-center rounded-full border border-border/70 bg-background text-foreground shadow-sm",
                      )
                      .children(mode === "light" ? Icons.sun(h, 12) : Icons.moon(h, 12)),
                  ]
                : null,
            );
        }),
      ),
      h.div.class("flex items-center gap-2 px-3 pt-2 pb-3").children(
        h.div.class("min-w-0 flex-1").children(
          h.button
            .attr("type", "button")
            .attr(
              "aria-label",
              activeModes.length > 0
                ? m(msg`Use ${{ label }} theme, currently active`)
                : m(msg`Use ${{ label }} theme`),
            )
            .attr("aria-pressed", activeModes.length > 0 ? "true" : "false")
            .class(
              "block max-w-full min-w-0 cursor-pointer truncate rounded-sm text-left text-sm font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card focus-visible:ring-inset",
            )
            .on("click", setTheme(pickTheme(state, card)))
            .attr("dir", textDirection(card.theme?.collection?.label ?? label))
            .children(card.theme?.collection?.label ?? label),
        ),
        h.div.class("flex shrink-0 items-center gap-1").children(
          action(
            "duplicate",
            "ghost",
            CoreFormMessage.PressedCreateTheme({ seedId: card.id, copyOf: label }),
            m(msg`Duplicate ${{ label }}`),
            m(msg("Duplicate theme")),
            "copy",
          ),
          card.custom && card.theme
            ? [
                action(
                  "edit",
                  "ghost",
                  CoreFormMessage.PressedEditTheme({ id: card.theme.id }),
                  m(msg`Edit ${{ label }}`),
                  m(msg("Edit theme")),
                  "pencil",
                ),
                action(
                  "export",
                  "ghost",
                  CoreFormMessage.PressedCopy({
                    text: serializeThemeFile(card.theme),
                    label: asText(msg`${{ label }} as a theme file`),
                  }),
                  m(msg`Export ${{ label }}`),
                  m(msg("Export theme file")),
                  "fileJson",
                ),
                action(
                  "remove",
                  "ghost-destructive",
                  CoreFormMessage.PressedRemoveTheme({ id: card.theme.id }),
                  m(msg`Remove ${{ label }}`),
                  m(msg("Remove theme")),
                  "trash",
                ),
              ]
            : null,
        ),
      ),
    );
}

function ThemeImportDialog(
  h: CoreFormH,
  m: M,
  dialog: Extract<CoreThemeDialog, { _tag: "Import" }>,
  installedCollections: ReadonlyArray<string>,
) {
  return Dialog.Root(h, {
    key: "theme-import",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => CoreFormMessage.ClosedThemeDialog() }),
    view: (parts) =>
      Dialog.Content(h, parts, {
        size: "3xl",
        resolve: m,
        children: [
          Dialog.Header(h).children(Dialog.Title(h, parts).children(m(msg("Add a theme")))),
          Dialog.Panel(h).children(
            ThemeSearch(h, {
              props: { installedCollections },
              onEmit: {
                InstalledCollection: ({ collectionId, themes }) =>
                  CoreFormMessage.InstalledThemeCollection({ collectionId, themes }),
              },
            }),
            h.div
              .attr("aria-hidden", "true")
              .class("flex items-center gap-3")
              .children(
                h.div.class("h-px flex-1 bg-border"),
                h.span
                  .class("text-2xs tracking-wider text-muted-foreground uppercase")
                  .children(m(msg("or import a file"))),
                h.div.class("h-px flex-1 bg-border"),
              ),
            h.div.class("space-y-4").children(
              h.div
                .class(
                  "flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed px-3 py-3 transition-colors",
                  dialog.dropActive ? "border-ring bg-accent/20" : "border-border/80 bg-muted/20",
                )
                .dropTarget({ accepts: ["Files"], dropEffect: "copy" })
                .on("drop", ({ files }) => {
                  const file = files[0];
                  if (files.length > 1)
                    return CoreFormMessage.ChoseThemeFiles({ files: [...files] });
                  return file
                    ? CoreFormMessage.ChoseThemeFile({ file })
                    : CoreFormMessage.ChangedThemeDrop({ active: false });
                })
                .on("dragenter", CoreFormMessage.ChangedThemeDrop({ active: true }))
                .on("dragleave", CoreFormMessage.ChangedThemeDrop({ active: false }))
                .children(
                  h.div.class("min-w-0").children(
                    h.p.class("text-sm font-medium").children(m(msg("Theme file"))),
                    h.p
                      .attr("dir", "ltr")
                      .class("truncate text-xs text-muted-foreground")
                      .children(dialog.fileName ?? m(msg("Drop T3 Code or VS Code .json files"))),
                  ),
                  isElectron
                    ? Button(h, {
                        variant: "outline",
                        size: "sm",
                        onPress: CoreFormMessage.PressedChooseThemeFiles(),
                      }).children(Icons.download(h, 14), m(msg("Choose files")))
                    : h.label
                        .class(buttonClass({ variant: "outline", size: "sm" }), "cursor-pointer")
                        .children(
                          Icons.download(h, 14),
                          m(msg("Choose files")),
                          h.input
                            .attr("type", "file")
                            .attr("accept", ".json,application/json")
                            .attr("multiple", "")
                            .attr("aria-label", m(msg("Theme file")))
                            .class("sr-only")
                            .value("")
                            .on("change", ({ files }) => {
                              const file = files[0];
                              if (files.length > 1)
                                return CoreFormMessage.ChoseThemeFiles({ files: [...files] });
                              return file ? CoreFormMessage.ChoseThemeFile({ file }) : undefined;
                            }),
                        ),
                ),
              h.div.class("space-y-2").children(
                h.label
                  .attr("for", "theme-json-editor")
                  .class("text-sm font-medium")
                  .children(m(msg("Theme JSON"))),
                ThemeJsonEditor(h, {
                  id: "theme-json-editor",
                  label: m(msg("Theme JSON")),
                  placeholder:
                    // oxlint-disable-next-line t3code/no-untranslated-copy -- a JSON example
                    '{\n  "version": 1,\n  "name": "Rosewood",\n  "appearance": "light",\n  "colors": { ... }\n}',
                  value: dialog.text,
                  onInput: (value) => CoreFormMessage.UpdatedThemeImportText({ value }),
                }),
              ),
              h.div.class("flex flex-col-reverse gap-2 sm:flex-row sm:justify-end").children(
                Button(h, {
                  variant: "ghost",
                  onPress: CoreFormMessage.ClosedThemeDialog(),
                }).children(m(msg("Cancel"))),
                Button(h, {
                  disabled: dialog.text.trim().length === 0,
                  onPress: CoreFormMessage.PressedInstallThemes(),
                }).children(Icons.plus(h, 14), m(msg("Add theme"))),
              ),
            ),
            dialog.error
              ? Alert(h, { variant: "error" })
                  .attr("aria-live", "polite")
                  .children(resolveCopy(m, dialog.error))
              : null,
          ),
        ],
      }),
  });
}

/**
 * apps/web's ThemeEditorPanel: a panel beside the app rather than a modal, so a color's uses can
 * be spotlit in the app and Inspect can pick a color from it.
 */
function ThemeEditorPanel(
  h: CoreFormH,
  m: M,
  state: CoreThemeState,
  dialog: Extract<CoreThemeDialog, { _tag: "Editor" }>,
) {
  const colors = { ...standardColors(dialog.appearance), ...dialog.colors } as ThemeColors;
  const colorQuery = dialog.colorQuery ?? "";
  const roles = themeRolesMatching(colorQuery, m);
  const mergeTarget = themeMergeTarget(state, dialog.name, dialog.editingId);
  const inspecting = dialog.inspecting === true;
  const selected =
    dialog.selectedRole !== undefined && isThemeColorRole(dialog.selectedRole)
      ? dialog.selectedRole
      : null;
  const appearanceOption = (appearance: ThemeAppearance, label: string) => {
    const lock = themeEditorLock(state, dialog, appearance);
    return {
      value: appearance,
      label,
      disabled: lock !== null,
      ...(lock === null ? {} : { description: resolveCopy(m, lock) }),
    };
  };
  const title = dialog.editingId ? m(msg("Edit theme")) : m(msg("Create theme"));
  const saveLabel =
    dialog.editingId !== null
      ? mergeTarget !== null
        ? m(msg`Merge into “${{ label: mergeTarget.label }}”`)
        : m(msg("Save changes"))
      : mergeTarget !== null
        ? dialog.appearance === "light"
          ? m(msg("Add light palette"))
          : m(msg("Add dark palette"))
        : m(msg("Create theme"));
  const usageCount = dialog.usageCount ?? 0;
  const status = inspecting
    ? m(msg("Select an element · Esc to cancel"))
    : selected !== null
      ? m(
          msg`${{ label: themeEditorRoleLabel(selected, m) }} · ${plural({ count: usageCount }, { one: part`${{ count: usageCount }} use`, other: part`${{ count: usageCount }} uses` })}`,
        )
      : m(msg("Select a color below"));
  return h.div
    .key("theme-editor")
    .attr("role", "dialog")
    .attr("aria-label", title)
    .attr("data-theme-editor-panel", "")
    .onMount(RestoreThemeEditorOpener({}))
    .class(
      "dialog-glass fixed right-4 bottom-4 z-[110] flex max-h-[min(42rem,calc(100dvh-6rem))] w-[min(26rem,calc(100vw-2rem))] flex-col overflow-hidden rounded-xl border text-popover-foreground",
    )
    .on(
      "keydown",
      ({ key, composing }) =>
        key === "Escape" && !composing ? CoreFormMessage.ClosedThemeDialog() : undefined,
      { preventDefault: true },
    )
    .children(
      selected !== null && !inspecting
        ? h.span
            .key("usage")
            .class("hidden")
            .onMount(
              ShowThemeRoleUsage({ roles: themeRoleUsageRoles(selected) }).pipe(
                Mount.map((count) => CoreFormMessage.CountedThemeRoleUsage({ count })),
              ),
            )
        : null,
      inspecting
        ? h.span
            .key("inspect")
            .class("hidden")
            .onMount(
              InspectThemeColors({
                labels: Object.fromEntries(
                  THEME_COLOR_ROLES.map((role) => [role, themeEditorRoleLabel(role, m)]),
                ),
              }).pipe(
                Mount.map((event) =>
                  event._tag === "Picked"
                    ? CoreFormMessage.PickedInspectedThemeRole({ role: event.role })
                    : event._tag === "Disarmed"
                      ? CoreFormMessage.DisarmedThemeInspect()
                      : CoreFormMessage.CancelledThemeInspect(),
                ),
              ),
            )
        : null,
      h.div.class("flex items-center gap-1 border-b border-border/70 px-3 py-2").children(
        h.div
          .class("flex min-w-0 flex-1 items-baseline gap-2")
          .children(
            h.h2.class("shrink-0 truncate text-sm font-medium").children(title),
            h.p.class("truncate text-xs text-muted-foreground").children(status),
          ),
        Tooltip.Trigger(h, {
          key: "inspect",
          label: inspecting
            ? m(msg("Cancel and clear the selection"))
            : m(msg("Pick a color from the app")),
          render: (trigger) =>
            Button(h, {
              element: trigger(h.button),
              size: "xs",
              variant: inspecting ? "secondary" : "ghost",
              onPress: CoreFormMessage.PressedInspectThemeColors(),
            })
              .attr(
                "aria-label",
                inspecting ? m(msg("Cancel inspecting app colors")) : m(msg("Inspect app colors")),
              )
              .attr("aria-pressed", inspecting ? "true" : "false")
              .children(
                LucideIcon(h, MousePointer2, { size: 14 }),
                inspecting ? m(msg("Cancel")) : m(msg("Inspect")),
              ),
        }),
        Button(h, {
          size: "icon-xs",
          variant: "ghost",
          onPress: CoreFormMessage.ClosedThemeDialog(),
        })
          .attr("aria-label", m(msg("Close the theme editor")))
          .children(LucideIcon(h, X, { size: 14 })),
      ),
      h.div.class("min-h-0 flex-1 overflow-y-auto p-3").children(
        h.div.class("flex flex-col gap-4").children(
          h.div.class("flex flex-wrap items-end gap-3").children(
            h.label.class("flex min-w-48 flex-1 flex-col gap-1.5 text-xs font-medium").children(
              m(msg("Theme name")),
              Input(h, {
                value: dialog.name,
                size: "sm",
                onUpdate: (value) => CoreFormMessage.UpdatedThemeEditorName({ value }),
              })
                .attr("aria-label", m(msg("Theme name")))
                .attr("dir", "auto")
                .attr(
                  "placeholder",
                  dialog.editingId === null ? m(msg("e.g. Rosewood")) : m(msg("Theme name")),
                )
                .attr("maxlength", "48"),
            ),
            h.label.class("flex flex-col gap-1.5 text-xs font-medium").children(
              m(msg("Appearance")),
              SettingsSelect(h, {
                key: "theme-appearance",
                label: m(msg("Theme appearance")),
                value: dialog.appearance,
                options: [
                  appearanceOption("light", m(msg("Light"))),
                  appearanceOption("dark", m(msg("Dark"))),
                ],
                onChange: (appearance) =>
                  CoreFormMessage.SelectedThemeEditorAppearance({ appearance }),
                width: "w-32",
              }),
            ),
          ),
          ThemeWireframe(h, [{ colors }]),
          Input(h, {
            value: colorQuery,
            size: "sm",
            onUpdate: (value) => CoreFormMessage.UpdatedThemeColorFilter({ value }),
          })
            .attr("aria-label", m(msg("Filter colors")))
            .attr("placeholder", m(msg("Filter colors")))
            .on(
              "keydown",
              ({ key, composing, alt, ctrl, meta, shift }) =>
                key === "Escape" &&
                colorQuery.length > 0 &&
                !composing &&
                !(alt || ctrl || meta || shift)
                  ? CoreFormMessage.UpdatedThemeColorFilter({ value: "" })
                  : undefined,
              { preventDefault: true },
            ),
          roles.length === 0
            ? h.p.class("text-xs text-muted-foreground").children(m(msg("No matches.")))
            : null,
          h.div.class("grid gap-1").children(
            roles.map(([role, label]) =>
              ThemeColorRow(h, m, {
                role,
                label: m(label),
                value: colors[role],
                selected: selected === role,
                reveal: selected === role ? (dialog.picks ?? 0) : 0,
              }),
            ),
          ),
          dialog.error
            ? Alert(h, { variant: "error", size: "sm" }).children(resolveCopy(m, dialog.error))
            : null,
        ),
      ),
      h.div
        .class("flex items-center justify-end gap-2 border-t border-border/70 px-3 py-2")
        .children(
          Button(h, {
            variant: "ghost",
            size: "sm",
            onPress: CoreFormMessage.ClosedThemeDialog(),
          }).children(m(msg("Cancel"))),
          Button(h, {
            size: "sm",
            disabled: dialog.name.trim() === "",
            onPress: CoreFormMessage.PressedSaveTheme(),
          }).children(saveLabel),
        ),
    );
}

/** apps/web's ThemeColorField: the color's name toggles its usage spotlight beside its swatch. */
function ThemeColorRow(
  h: CoreFormH,
  m: M,
  row: {
    readonly role: ThemeColorRole;
    readonly label: string;
    readonly value: string;
    readonly selected: boolean;
    /** Above zero, the pick that scrolls this row into view. */
    readonly reveal: number;
  },
) {
  const { role, label, selected } = row;
  return h.div
    .key(role)
    .attr("data-theme-color-role", role)
    .class(
      "flex min-h-11 min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 transition-[background-color,box-shadow]",
      selected ? "bg-accent/60 inset-ring inset-ring-ring" : "",
    )
    .children(
      row.reveal > 0
        ? h.span.key(`reveal:${row.reveal}`).class("hidden").onMount(RevealThemeColorRow({ role }))
        : null,
      Tooltip.Trigger(h, {
        key: `usage:${role}`,
        label: selected
          ? m(msg`Hide where ${{ label }} is used`)
          : m(msg`Show where ${{ label }} is used`),
        render: (trigger) =>
          trigger(h.button.attr("type", "button"))
            .attr(
              "aria-label",
              selected ? m(msg`Hide ${{ label }} usage`) : m(msg`Show ${{ label }} usage`),
            )
            .attr("aria-pressed", selected ? "true" : "false")
            .class(
              "flex min-w-0 flex-1 cursor-pointer items-center rounded-md text-left text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            )
            .on("click", () => CoreFormMessage.ToggledThemeRoleUsage({ role }))
            .children(h.span.class("min-w-0 flex-1 truncate").children(label)),
      }),
      h.div.class("ml-auto flex shrink-0 items-center gap-2").children(
        ThemeColorPicker(h, {
          key: `color:${role}`,
          props: { label, value: row.value, id: `theme-color-${role}` },
          onEmit: ({ value }) => CoreFormMessage.UpdatedThemeEditorColor({ role, value }),
        }),
        h.code.class("text-[11px] text-muted-foreground").children(row.value),
      ),
    );
}

function RemoveThemeDialog(h: CoreFormH, m: M, label: string) {
  return Dialog.AlertRoot(h, {
    key: "theme-remove",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => CoreFormMessage.PressedCancelRemoveTheme() }),
    view: (parts) =>
      Dialog.Content(h, parts, {
        size: "sm",
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, parts).children(m(msg`Remove “${{ label }}”?`)),
            Dialog.Description(h, parts).children(
              m(msg("You can bring it back anytime by importing its JSON file.")),
            ),
          ),
          Dialog.Footer(h).children(
            Button(h, {
              variant: "outline",
              size: "sm",
              onPress: CoreFormMessage.PressedCancelRemoveTheme(),
            }).children(m(msg("Cancel"))),
            Button(h, {
              variant: "destructive",
              size: "sm",
              onPress: CoreFormMessage.PressedConfirmRemoveTheme(),
            }).children(m(msg("Remove theme"))),
          ),
        ],
      }),
  });
}

function ThemeLibrary(h: CoreFormH, { m, model, theme: state }: CoreFormContext) {
  if (state === null) {
    // Same headings, mode cards (wireframe + label) and theme cards as the loaded library.
    return h.div
      .attr("role", "status")
      .attr("aria-label", m(msg("Loading themes…")))
      .class("space-y-3")
      .children(
        h.div
          .class("flex min-h-7 items-center px-3 text-base font-semibold text-foreground sm:px-4")
          .children(settingTitle("color-scheme", m)),
        h.div
          .attr("aria-hidden", "true")
          .class("grid w-full grid-cols-3 gap-3")
          .children(
            [0, 1, 2].map((index) =>
              Skeleton(h, { shape: "panel" }).key(String(index)).class("h-45"),
            ),
          ),
        h.div
          .class("flex min-h-8 flex-wrap items-center justify-between gap-3 px-3 pt-5 sm:px-4")
          .children(
            h.div
              .class("text-base font-semibold text-foreground")
              .children(settingTitle("theme", m)),
            h.div
              .attr("aria-hidden", "true")
              .class("flex items-center gap-2")
              .children(Skeleton(h).class("h-7 w-28 sm:h-6"), Skeleton(h).class("h-7 w-24 sm:h-6")),
          ),
        h.div
          .attr("aria-hidden", "true")
          .class("grid w-full gap-2")
          .style({ gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 16rem), 1fr))" })
          .children(
            [0, 1, 2].map((index) =>
              Skeleton(h, { shape: "panel" }).key(String(index)).class("h-32.5 sm:h-31.5"),
            ),
          ),
      );
  }
  const resolved = resolveCoreTheme(state, model.systemDark);
  const lightColors = previewColors(findTheme(state, themeIdForMode(state, "light")), "light");
  const darkColors = previewColors(findTheme(state, themeIdForMode(state, "dark")), "dark");
  const cards: ReadonlyArray<ThemeCard> = [
    { id: null, label: "T3 Code", theme: null, custom: false },
    ...themeDefinitions(state).map((theme) => ({
      id: theme.id,
      label: theme.label,
      theme,
      custom: state.customThemes.some((custom) => custom.id === theme.id),
    })),
  ];
  const removing = state.customThemes.find((theme) => theme.id === model.removeThemeId);
  return h.div
    .attr("id", "theme")
    .class("space-y-3")
    .children(
      h.h3
        .attr("id", "color-scheme")
        .class("flex min-h-7 items-center px-3 text-base font-semibold text-foreground sm:px-4")
        .children(settingTitle("color-scheme", m)),
      h.div
        .attr("role", "group")
        .attr("aria-label", m(msg("Appearance mode")))
        .class("grid w-full grid-cols-3 gap-3")
        .children(
          (["system", "light", "dark"] as const).map((mode) => {
            const active = state.appearanceMode === mode;
            return h.button
              .key(mode)
              .attr("type", "button")
              .attr("aria-pressed", active ? "true" : "false")
              .attr("aria-label", m(MODE_ARIA[mode]))
              .class(
                "flex cursor-pointer flex-col items-stretch gap-1.5 rounded-xl border p-2 outline-none transition-colors focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-7 focus-visible:outline-foreground/60",
                active
                  ? "border-transparent bg-accent/30 ring-2 ring-ring ring-inset forced-colors:bg-[Highlight]"
                  : "border-border/70 bg-card/60 hover:bg-accent/10",
              )
              .on("click", setAppearanceMode(mode))
              .children(
                ThemeWireframe(
                  h,
                  mode === "system"
                    ? [
                        { colors: lightColors, clip: "left" },
                        { colors: darkColors, clip: "right" },
                      ]
                    : [{ colors: mode === "light" ? lightColors : darkColors }],
                ),
                h.span
                  .class(
                    "flex items-center justify-center text-xs font-medium",
                    active ? "text-foreground" : "text-muted-foreground",
                  )
                  .children(m(MODE_LABELS[mode])),
              );
          }),
        ),
      h.div
        .class("flex min-h-8 flex-wrap items-center justify-between gap-3 px-3 pt-5 sm:px-4")
        .children(
          h.h3.class("text-base font-semibold text-foreground").children(settingTitle("theme", m)),
          h.div.class("flex flex-wrap items-center justify-end gap-2").children(
            Button(h, {
              variant: "outline",
              size: "xs",
              onPress: CoreFormMessage.PressedCreateTheme({ seedId: resolved.themeId }),
            }).children(CoreIcon(h, "paintbrush", 12), m(msg("Create theme"))),
            Button(h, {
              variant: "outline",
              size: "xs",
              onPress: CoreFormMessage.PressedImportTheme(),
            }).children(Icons.plus(h, 12), m(msg("Add theme"))),
          ),
        ),
      h.div
        .class("grid w-full gap-2")
        .style({ gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 16rem), 1fr))" })
        .children(cards.map((card) => ThemeCardView(h, m, state, card))),
      model.themeDialog?._tag === "Import"
        ? ThemeImportDialog(
            h,
            m,
            model.themeDialog,
            state.customThemes.flatMap((theme) => (theme.collection ? [theme.collection.id] : [])),
          )
        : null,
      model.themeDialog?._tag === "Editor"
        ? ThemeEditorPanel(h, m, state, model.themeDialog)
        : null,
      removing ? RemoveThemeDialog(h, m, removing.label) : null,
    );
}

function sizeOptions(min: number, max: number) {
  return Array.from({ length: max - min + 1 }, (_, index) => {
    const value = String(min + index);
    return { value, label: `${value} px` };
  });
}

function FontRow<C extends View.Children<CoreFormMessage> = []>(
  h: CoreFormH,
  context: CoreFormContext,
  options: {
    readonly id: string;
    readonly title?: string;
    readonly description: string;
    readonly resetLabel: string;
    readonly family: FontFamilyKey;
    readonly size: keyof Pick<
      ClientSettings,
      "fontSizeInterface" | "fontSizePrompt" | "fontSizeCode" | "fontSizeTerminal"
    >;
    readonly sizeLabel: string;
    readonly min: number;
    readonly max: number;
    readonly isSize: (value: number) => boolean;
    readonly placeholder: string;
    readonly preview?: C;
  },
) {
  const { m, client, model } = context;
  const family = client[options.family];
  const size = client[options.size];
  const edited = model.fonts.edited.includes(options.family);
  const field = context.fonts[options.family];
  const draft = edited ? field.value : family;
  const dirty = family !== DEFAULTS[options.family] || size !== DEFAULTS[options.size];
  const problem = field._tag === "Invalid" ? field.errors[0] : null;
  const familyLabel = m(msg`${{ title: options.title ?? settingTitle(options.id, m) }} family`);
  return Settings.Row(h, {
    id: options.id,
    title: options.title ?? settingTitle(options.id, m),
    children: options.preview ?? [],
    description: problem
      ? h.span.children(
          options.description,
          " ",
          h.span.class("text-destructive").children(resolveCopy(m, problem)),
        )
      : options.description,
    reset: dirty
      ? Settings.ResetButton(h, {
          label: options.resetLabel,
          onPress: setClient({
            [options.family]: DEFAULTS[options.family],
            [options.size]: DEFAULTS[options.size],
          }),
        })
      : null,
    controls: [
      h.div.class("flex w-full items-center gap-2 sm:w-auto").children(
        // apps/web: a list of the installed families once the browser grants it, else the name.
        context.installedFonts
          ? FontFamilyPicker(h, {
              key: `${options.id}-family-picker`,
              props: {
                label: familyLabel,
                defaultFamily: options.placeholder,
                selectedFamily: family.trim(),
                requireMonospace: FONT_REQUIRES_MONOSPACE[options.family],
                initialOpen: model.fontFocus === options.family,
              },
              onEmit: (event) =>
                event._tag === "Picked"
                  ? CoreFormMessage.PickedFontFamily({ key: options.family, family: event.family })
                  : CoreFormMessage.RefusedFontFamily({ family: event.family }),
            })
          : Input(h, {
              value: draft,
              onUpdate: (value) =>
                CoreFormMessage.UpdatedFontFamily({ key: options.family, value }),
              size: "sm",
              width: "w-full flex-1 sm:w-44",
              invalid: Boolean(problem),
            })
              .attr("type", "text")
              .attr("aria-label", familyLabel)
              .attr("placeholder", options.placeholder)
              .attr("spellcheck", "false")
              .style({ fontFamily: draft.trim() ? draft : "inherit" })
              .on("focus", () => CoreFormMessage.FocusedFontFamily({ key: options.family }))
              .on("blur", () => CoreFormMessage.BlurredFontFamily())
              .on("change", ({ value }) =>
                value.trim() !== family.trim() || problem
                  ? CoreFormMessage.CommittedFontFamily({ key: options.family })
                  : undefined,
              ),
        SettingsSelect(h, {
          key: `${options.id}-size`,
          value: String(size),
          label: options.sizeLabel,
          options: sizeOptions(options.min, options.max),
          onChange: (value) => {
            const next = Number(value);
            return options.isSize(next) ? setClient({ [options.size]: next }) : undefined;
          },
          width: "w-24",
        }),
      ),
    ],
  });
}

function TypographySection(h: CoreFormH, context: CoreFormContext) {
  const { m } = context;
  const { client, device, model } = context;
  const advanced = device.typographyAdvanced;
  const defaults = fontDefaultFamilies();
  const theme = context.props.theme ?? "dark";
  const terminal = (family: string, size: number) =>
    TerminalFontPreview(h, m, { family, size, theme });
  const sansLabel = defaults.sans ?? m(msg("System default"));
  const monoLabel = defaults.code ?? m(msg("System monospace"));
  const rows = advanced
    ? [
        FontRow(h, context, {
          id: "interface-font",
          description: m(msg("Everything outside code blocks and the terminal.")),
          resetLabel: m(msg("Reset interface font to default")),
          family: "fontFamilySans",
          size: "fontSizeInterface",
          sizeLabel: m(msg("Interface font size")),
          min: MIN_INTERFACE_FONT_SIZE,
          max: MAX_INTERFACE_FONT_SIZE,
          isSize: isInterfaceFontSize,
          placeholder: sansLabel,
        }),
        FontRow(h, context, {
          id: "prompt-font",
          preview: [PromptFontPreview(h, m)],
          description: m(msg("Only the box you write prompts in. Mono works well here.")),
          resetLabel: m(msg("Reset prompt font to default")),
          family: "fontFamilyComposer",
          size: "fontSizePrompt",
          sizeLabel: m(msg("Prompt font size")),
          min: MIN_PROMPT_FONT_SIZE,
          max: MAX_PROMPT_FONT_SIZE,
          isSize: isPromptFontSize,
          placeholder: client.fontFamilySans.trim() || sansLabel,
        }),
        FontRow(h, context, {
          id: "code-font",
          preview: [CodeFontPreview(h, theme)],
          description: m(msg("Code blocks, diffs, and file previews.")),
          resetLabel: m(msg("Reset code font to default")),
          family: "fontFamilyCode",
          size: "fontSizeCode",
          sizeLabel: m(msg("Code font size")),
          min: MIN_CODE_FONT_SIZE,
          max: MAX_CODE_FONT_SIZE,
          isSize: isCodeFontSize,
          placeholder: monoLabel,
        }),
        FontRow(h, context, {
          id: "terminal-font",
          preview: [terminal(client.fontFamilyTerminal, client.fontSizeTerminal)],
          description: m(msg("Terminal output, independent from code blocks and diffs.")),
          resetLabel: m(msg("Reset terminal font to default")),
          family: "fontFamilyTerminal",
          size: "fontSizeTerminal",
          sizeLabel: m(msg("Terminal font size")),
          min: MIN_TERMINAL_FONT_SIZE,
          max: MAX_TERMINAL_FONT_SIZE,
          isSize: isTerminalFontSize,
          placeholder: monoLabel,
        }),
      ]
    : [
        FontRow(h, context, {
          id: "interface-font",
          preview: [PromptFontPreview(h, m)],
          description: m(msg("Everything outside code blocks and the terminal.")),
          resetLabel: m(msg("Reset interface font to default")),
          family: "fontFamilySans",
          size: "fontSizeInterface",
          sizeLabel: m(msg("Interface font size")),
          min: MIN_INTERFACE_FONT_SIZE,
          max: MAX_INTERFACE_FONT_SIZE,
          isSize: isInterfaceFontSize,
          placeholder: sansLabel,
        }),
        FontRow(h, context, {
          id: "code-font",
          preview: [
            CodeFontPreview(h, theme),
            terminal(client.fontFamilyCode, client.fontSizeCode),
          ],
          title: m(msg("Monospace font")),
          description: m(msg("Code blocks, diffs, file previews, and the terminal.")),
          resetLabel: m(msg("Reset monospace font to default")),
          family: "fontFamilyCode",
          size: "fontSizeCode",
          sizeLabel: m(msg("Code font size")),
          min: MIN_CODE_FONT_SIZE,
          max: MAX_CODE_FONT_SIZE,
          isSize: isCodeFontSize,
          placeholder: monoLabel,
        }),
      ];
  return Settings.Section(h, {
    id: "typography",
    title: m(msg("Typography")),
    children: [
      ...rows,
      Settings.Row(h, {
        id: "word-wrap",
        title: settingTitle("word-wrap", m),
        description: m(msg("Wrap long lines in code blocks, diffs, and file previews by default.")),
        reset:
          client.wordWrap !== DEFAULTS.wordWrap
            ? Settings.ResetButton(h, {
                label: m(msg("Reset word wrapping to default")),
                onPress: setClient({ wordWrap: DEFAULTS.wordWrap }),
              })
            : null,
        control: Switch(h, {
          checked: client.wordWrap,
          label: m(msg("Wrap code, diffs, and file previews by default")),
          onToggle: setClient({ wordWrap: !client.wordWrap }),
        }),
      }),
      Settings.AdvancedFold(h, {
        open: model.open["typography-advanced"] === true,
        onToggle: toggleFold("typography-advanced"),
        children: [
          Settings.Row(h, {
            id: "separate-fonts",
            title: settingTitle("separate-fonts", m),
            description: m(
              msg(
                "Set the prompt, code, and terminal fonts separately instead of one monospace font.",
              ),
            ),
            control: Switch(h, {
              checked: advanced,
              label: m(msg("Separate fonts")),
              onToggle: setDevice({ typographyAdvanced: !advanced }),
            }),
          }),
          isMacPlatform(navigator.platform)
            ? Settings.Row(h, {
                id: "font-smoothing",
                title: m(msg("Font smoothing")),
                description: m(
                  msg("Use thinner grayscale text smoothing instead of the macOS default."),
                ),
                reset:
                  client.fontSmoothing !== DEFAULTS.fontSmoothing
                    ? Settings.ResetButton(h, {
                        label: m(msg("Reset font smoothing to default")),
                        onPress: setClient({ fontSmoothing: DEFAULTS.fontSmoothing }),
                      })
                    : null,
                control: Switch(h, {
                  checked: client.fontSmoothing,
                  label: m(msg("Font smoothing")),
                  onToggle: setClient({ fontSmoothing: !client.fontSmoothing }),
                }),
              })
            : null,
        ],
      }),
    ],
  });
}

// apps/web ThreadDetailsItemsRow, whose menu is the card's own ThreadDetailsItemsMenuItems.
const RESET_THREAD_DETAILS = "\u0000reset";

function ThreadDetailsRow(h: CoreFormH, { m, client, model }: CoreFormContext) {
  const enabled = THREAD_DETAILS_ITEMS.filter((item) => threadDetailsVisible(item, client)).length;
  const total = THREAD_DETAILS_ITEMS.length;
  const isDefault =
    THREAD_DETAILS_ITEMS.every(
      (item) => threadDetailsVisible(item, client) === item.defaultVisible,
    ) && client.threadDetailsOrder.length === 0;
  const reset = setClient({
    threadDetailsItems: {},
    threadDetailsOrder: [],
    threadDetailsUsageEnabled: false,
  });
  return Settings.Row(h, {
    id: "thread-details-items",
    title: settingTitle("thread-details-items", m),
    description: m(
      msg(
        "Choose what the thread details card shows. On the card, right-click for this list or drag an item to move it.",
      ),
    ),
    reset: isDefault
      ? null
      : Settings.ResetButton(h, {
          label: m(msg("Reset thread details to default")),
          onPress: reset,
        }),
    control: Menu.Root(h, {
      key: "thread-details-items",
      props: {
        open: model.open["thread-details-items"] === true,
        items: [
          ...THREAD_DETAILS_ITEMS.map((item) => ({
            value: item.id,
            label: m(item.label),
            checked: threadDetailsVisible(item, client),
          })),
          { value: RESET_THREAD_DETAILS, label: m(msg("Reset to default")), disabled: isDefault },
        ],
        side: "bottom",
        align: "end",
      },
      onEmit: Menu.events(h, {
        onOpen: () => setFold("thread-details-items", true),
        onClose: () => setFold("thread-details-items", false),
        onPick: (value, checked) => {
          if (value === RESET_THREAD_DETAILS) return reset;
          const item = THREAD_DETAILS_ITEMS.find((entry) => entry.id === value);
          return item === undefined
            ? undefined
            : setClient({
                threadDetailsItems: setThreadDetailsItem(
                  client,
                  item,
                  checked ?? !threadDetailsVisible(item, client),
                ),
              });
        },
      }),
      view: (menu) =>
        h.div.class("contents").children(
          Button(h, {
            variant: "outline",
            size: "sm",
            align: "between",
            element: menu.trigger({ element: h.button }),
          })
            .attr("aria-label", m(msg`Thread details: ${{ enabled }} of ${{ total }} on`))
            .class("w-full sm:w-40")
            .children(m(msg`${{ enabled }} of ${{ total }} on`), Icons.chevronDown(h, 12)),
          Menu.Popup(h, menu).children(
            Menu.GroupLabel(h, menu, { group: "thread-details-items" }).children(
              m(msg("Show in thread details")),
            ),
            THREAD_DETAILS_ITEMS.map((item) =>
              Menu.CheckboxItem(h, menu, { value: item.id })
                .key(item.id)
                .attr("aria-label", m(item.label))
                .children(h.span.class("col-start-2").children(m(item.label))),
            ),
            Menu.Separator(h, menu),
            Menu.Item(h, menu, { value: RESET_THREAD_DETAILS }).children(
              m(msg("Reset to default")),
            ),
          ),
        ),
    }),
  });
}

function AppearanceSettingsView(h: CoreFormH, context: CoreFormContext) {
  const { m } = context;
  const { client, model } = context;
  return [
    Settings.Section(h, {
      id: "appearance",
      title: m(msg("Colors & themes")),
      hideTitle: true,
      plain: true,
      children: [ThemeLibrary(h, context)],
    }),
    Settings.Section(h, {
      id: "appearance-interface",
      title: m(msg("Interface")),
      children: [
        Settings.Row(h, {
          id: "setting-appearance-contrast",
          title: settingTitle("setting-appearance-contrast", m),
          description: m(msg("Adjust the contrast of colors and borders across the interface.")),
          reset:
            client.appearanceContrast !== DEFAULTS.appearanceContrast
              ? Settings.ResetButton(h, {
                  label: m(msg("Reset contrast to default")),
                  onPress: setClient({ appearanceContrast: DEFAULTS.appearanceContrast }),
                })
              : null,
          control: Slider(h, {
            key: "appearance-contrast",
            label: m(msg("Contrast")),
            value: client.appearanceContrast,
            min: MIN_APPEARANCE_CONTRAST,
            max: MAX_APPEARANCE_CONTRAST,
            step: 5,
            readout: { unit: "%" },
            onChange: (appearanceContrast) => setClient({ appearanceContrast }),
          }),
        }),
        Settings.Row(h, {
          id: "setting-glass-opacity",
          title: settingTitle("setting-glass-opacity", m),
          description: m(msg("Higher values make menus, dialogs, and the composer more solid.")),
          reset:
            client.glassOpacity !== DEFAULTS.glassOpacity
              ? Settings.ResetButton(h, {
                  label: m(msg("Reset glass opacity to default")),
                  onPress: setClient({ glassOpacity: DEFAULTS.glassOpacity }),
                })
              : null,
          control: Slider(h, {
            key: "glass-opacity",
            label: m(msg("Glass opacity")),
            value: client.glassOpacity,
            min: MIN_GLASS_OPACITY,
            max: MAX_GLASS_OPACITY,
            step: 5,
            readout: { unit: "%" },
            onChange: (glassOpacity) => setClient({ glassOpacity }),
          }),
        }),
        Settings.Row(h, {
          id: "shared-panel-width",
          title: settingTitle("shared-panel-width", m),
          description: m(
            msg(
              "Use one right panel width in every thread. When off, each thread keeps its own width.",
            ),
          ),
          reset:
            client.sharedPanelWidth !== DEFAULTS.sharedPanelWidth
              ? Settings.ResetButton(h, {
                  label: m(msg("Reset shared panel width to default")),
                  onPress: setClient({ sharedPanelWidth: DEFAULTS.sharedPanelWidth }),
                })
              : null,
          control: Switch(h, {
            checked: client.sharedPanelWidth,
            label: m(msg("Use the same right panel width in every thread")),
            onToggle: setClient({ sharedPanelWidth: !client.sharedPanelWidth }),
          }),
        }),
        Settings.Row(h, {
          id: "chat-width",
          title: settingTitle("chat-width", m),
          description: m(msg("Set how wide messages and the composer can grow on large screens.")),
          reset:
            client.chatWidth !== DEFAULTS.chatWidth
              ? Settings.ResetButton(h, {
                  label: m(msg("Reset chat width to default")),
                  onPress: setClient({ chatWidth: DEFAULTS.chatWidth }),
                })
              : null,
          control: SettingsSelect(h, {
            key: "chat-width",
            value: client.chatWidth,
            label: m(msg("Chat width")),
            options: ChatWidth.literals.map((value) => ({
              value,
              label: m(CHAT_WIDTH_LABELS[value]),
              menuLabel: menuLabelOf(m, value),
            })),
            onChange: (value) => (isChatWidth(value) ? setClient({ chatWidth: value }) : undefined),
            width: "w-full sm:w-40",
          }),
        }),
        Settings.Row(h, {
          id: "html-preview-width",
          title: settingTitle("html-preview-width", m),
          description: m(
            msg("Let HTML previews in a chat grow wider than its messages, which stay centered."),
          ),
          reset:
            client.htmlPreviewWidth !== DEFAULTS.htmlPreviewWidth
              ? Settings.ResetButton(h, {
                  label: m(msg("Reset HTML preview width to default")),
                  onPress: setClient({ htmlPreviewWidth: DEFAULTS.htmlPreviewWidth }),
                })
              : null,
          control: SettingsSelect(h, {
            key: "html-preview-width",
            value: client.htmlPreviewWidth,
            label: m(msg("HTML preview width")),
            options: HtmlPreviewWidth.literals.map((value) => ({
              value,
              label: m(HTML_PREVIEW_WIDTH_LABELS[value]),
              menuLabel: menuLabelOf(m, value),
            })),
            onChange: (value) =>
              isHtmlPreviewWidth(value) ? setClient({ htmlPreviewWidth: value }) : undefined,
            width: "w-full sm:w-40",
          }),
        }),
        ThreadDetailsRow(h, context),
        SidebarRowLayoutSettings(h, {
          key: "sidebar-row-layout",
          props: {
            stored: client.sidebarRowLayout,
            environmentLabel: context.props.serverSummary?.environmentLabel ?? null,
            driver: context.props.serverSummary?.providers[0]?.driver ?? null,
            dark: context.props.theme === "dark",
            // apps/web starts the preview on several machines when the sidebar shows several.
            spansEnvironments:
              new Set(context.props.projects.map((project) => project.environmentId)).size > 1,
          },
          onEmit: { SavedLayout: ({ layout }) => setClient({ sidebarRowLayout: layout }) },
        }),
        Settings.Row(h, {
          id: "effort-display",
          title: settingTitle("effort-display", m),
          description: m(
            msg("Show reasoning effort in the composer as its name, such as High, or as bars."),
          ),
          reset:
            client.effortDisplay !== DEFAULTS.effortDisplay
              ? Settings.ResetButton(h, {
                  label: m(msg("Reset effort display to default")),
                  onPress: setClient({ effortDisplay: DEFAULTS.effortDisplay }),
                })
              : null,
          control: SettingsSelect(h, {
            key: "effort-display",
            value: client.effortDisplay,
            label: m(msg("Effort display")),
            options: EffortDisplay.literals.map((value) => ({
              value,
              label: m(EFFORT_DISPLAY_LABELS[value]),
              menuLabel: menuLabelOf(m, value),
            })),
            onChange: (value) =>
              isEffortDisplay(value) ? setClient({ effortDisplay: value }) : undefined,
            width: "w-full sm:w-40",
          }),
        }),
        Settings.Row(h, {
          id: "math-rendering",
          title: settingTitle("math-rendering", m),
          description: m(
            msg(
              "Typeset LaTeX math, such as $x^2$ or \\[x^2\\], in messages and Markdown previews. The composer keeps TeX source editable.",
            ),
          ),
          reset:
            client.mathRenderingEnabled !== DEFAULTS.mathRenderingEnabled
              ? Settings.ResetButton(h, {
                  label: m(msg("Reset math rendering to default")),
                  onPress: setClient({ mathRenderingEnabled: DEFAULTS.mathRenderingEnabled }),
                })
              : null,
          control: Switch(h, {
            checked: client.mathRenderingEnabled,
            label: m(msg("Render math")),
            onToggle: setClient({ mathRenderingEnabled: !client.mathRenderingEnabled }),
          }),
        }),
        Settings.AdvancedFold(h, {
          open: model.open["appearance-advanced"] === true,
          onToggle: toggleFold("appearance-advanced"),
          children: [
            Settings.Row(h, {
              id: "panel-animations",
              title: settingTitle("panel-animations", m),
              description: m(msg("Set how fast panels open and close.")),
              reset:
                client.panelAnimationDurationMs !== DEFAULTS.panelAnimationDurationMs
                  ? Settings.ResetButton(h, {
                      label: m(msg("Reset panel animations to default")),
                      onPress: setClient({
                        panelAnimationDurationMs: DEFAULTS.panelAnimationDurationMs,
                      }),
                    })
                  : null,
              control: Slider(h, {
                key: "panel-animation-duration",
                label: m(msg("Panel animation duration")),
                value: client.panelAnimationDurationMs,
                min: MIN_PANEL_ANIMATION_DURATION_MS,
                max: MAX_PANEL_ANIMATION_DURATION_MS,
                step: 25,
                readout: { unit: " ms" },
                onChange: (panelAnimationDurationMs) => setClient({ panelAnimationDurationMs }),
              }),
            }),
            Settings.Row(h, {
              id: "environment-identification",
              title: settingTitle("environment-identification", m),
              description: m(msg("Show Dev or Nightly artwork in the sidebar header.")),
              reset:
                client.environmentIdentificationMode !== DEFAULTS.environmentIdentificationMode
                  ? Settings.ResetButton(h, {
                      label: m(msg("Reset environment identification to default")),
                      onPress: setClient({
                        environmentIdentificationMode: DEFAULTS.environmentIdentificationMode,
                      }),
                    })
                  : null,
              control: SettingsSelect(h, {
                key: "environment-identification",
                value: client.environmentIdentificationMode,
                label: m(msg("Environment identification")),
                options: EnvironmentIdentificationMode.literals.map((value) => ({
                  value,
                  label: m(ENVIRONMENT_IDENTIFICATION_LABELS[value]),
                })),
                onChange: (value) =>
                  isEnvironmentIdentificationMode(value)
                    ? setClient({ environmentIdentificationMode: value })
                    : undefined,
                width: "w-full sm:w-40",
              }),
            }),
            Settings.Row(h, {
              id: "composer-context",
              title: settingTitle("composer-context", m),
              description: m(
                msg("Keep branch and worktree controls below the composer after a thread starts."),
              ),
              reset:
                client.persistComposerContextStrip !== DEFAULTS.persistComposerContextStrip
                  ? Settings.ResetButton(h, {
                      label: m(msg("Reset composer context to default")),
                      onPress: setClient({
                        persistComposerContextStrip: DEFAULTS.persistComposerContextStrip,
                      }),
                    })
                  : null,
              control: Switch(h, {
                checked: client.persistComposerContextStrip,
                label: m(msg("Keep composer context visible in active threads")),
                onToggle: setClient({
                  persistComposerContextStrip: !client.persistComposerContextStrip,
                }),
              }),
            }),
          ],
        }),
      ],
    }),
    TypographySection(h, context),
  ];
}

export const AppearanceSettings = makeCoreSettingsForm({
  name: "AppearanceSettings",
  server: false,
  theme: true,
  installedFonts: true,
  foldTargets: [
    ["typography-advanced", ["separate-fonts", "font-smoothing"]],
    ["appearance-advanced", ["panel-animations", "environment-identification", "composer-context"]],
  ],
  view: AppearanceSettingsView,
});
