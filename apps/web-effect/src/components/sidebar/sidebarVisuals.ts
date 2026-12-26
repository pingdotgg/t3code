import {
  markdownProseDirection,
  textDirection,
  type TextDirection,
} from "@t3tools/shared/textDirection";
import type * as Html from "effect/ui/html/Html";
import { msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { isProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ProjectIconColor } from "@t3tools/contracts/project";
import { type ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { projectMonogram } from "@t3tools/shared/projectMonogram";
import {
  findSearchTokenRanges,
  splitSearchText,
  type SearchMatchHint,
  type SearchRange,
} from "@t3tools/shared/paletteSearch";
import { searchMatchHintLabel } from "@t3tools/shared/paletteSearchCopy";

import {
  Archive,
  CircleCheck,
  Clock,
  Copy,
  Folder,
  FolderPlus,
  FolderTree,
  ListTree,
  Ungroup,
  GitBranch,
  GitFork,
  Hash,
  MailOpen,
  MessageSquare,
  MessageSquarePlus,
  MonitorUp,
  PanelLeft,
  PanelLeftClose,
  Pencil,
  Pin,
  PinOff,
  RefreshCw,
  Settings,
  Timer,
  Trash2,
  UserPlus,
} from "lucide";

import {
  Button,
  LucideIcon,
  Tooltip,
  type LucideIconNode,
  PlainButton,
  PROJECT_ICON_COLOR_CLASSES,
  ProjectIcon,
} from "../../ui/index.ts";
import { shortcutLabelForCommand } from "../../lib/keybindings.ts";
import type { SidebarProject } from "./sidebarLogic.ts";
import type { SidebarMenuIcon } from "./sidebarMenus.ts";
import { SidebarMessage } from "./sidebarSchema.ts";

type H = Html.H<SidebarMessage>;

export function sidebarToggleTitle(m: Messages, keybindings: ResolvedKeybindingsConfig): string {
  const shortcut = shortcutLabelForCommand("sidebar.toggle", { keybindings });
  return shortcut ? m(msg`Toggle main sidebar (${{ shortcut }})`) : m(msg("Toggle main sidebar"));
}

/** A sidebar control's tooltip; each tooltip keeps its own open state. */
export const sidebarTip = <M, B extends Tooltip.TriggerTarget<M>>(
  h: Html.H<M>,
  options: {
    readonly id: string;
    readonly label: string;
    readonly side?: "top" | "bottom" | "left" | "right";
    readonly element: B;
  },
) =>
  Tooltip.Trigger(h, {
    key: `tooltip-${options.id}`,
    label: options.label,
    side: options.side ?? "top",
    render: (trigger) => trigger(options.element),
  });

/**
 * apps/web's SidebarTrigger: a ghost icon button, or its white "media-navigation" look over the
 * stage artwork. The App draws it too, at the same spot, while the sidebar is collapsed.
 */
export function SidebarToggle<M>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly open: boolean;
    readonly onBackdrop: boolean;
    readonly onPress: M;
  },
) {
  return Button(h, {
    variant: options.onBackdrop ? "media-navigation" : "ghost",
    size: "icon-fixed-sm",
    onPress: options.onPress,
  })
    .attr("aria-label", options.label)
    .attr("aria-pressed", options.open ? "true" : "false")
    .attr("data-sidebar", "trigger")
    .children(LucideIcon(h, options.open ? PanelLeftClose : PanelLeft, { size: 16 }));
}

/**
 * apps/web's sidebar icon controls (SidebarMenuButton size "icon"): a square ghost button whose
 * icon takes the sidebar icon colour and brightens on hover.
 */
export function SidebarIconButton(
  h: H,
  options: {
    readonly label: string;
    readonly onPress?: SidebarMessage;
    /** A headless part's trigger to draw the button on, such as a popover's. */
    readonly element?: NonNullable<Parameters<typeof PlainButton<SidebarMessage>>[1]>["element"];
    readonly size?: 7 | 8;
    readonly active?: boolean;
    readonly disabled?: boolean;
    /** Shrinks only when its row runs out of room, as the footer's buttons do. */
    readonly shrinks?: boolean;
  },
) {
  return PlainButton(h, {
    ...(options.onPress ? { onPress: options.onPress } : {}),
    ...(options.disabled ? { disabled: true } : {}),
    ...(options.element ? { element: options.element } : {}),
  })
    .attr("aria-label", options.label)
    .attr("data-active", options.active ? "true" : undefined)
    .class(
      options.shrinks === true ? "min-w-0" : "shrink-0",
      "relative inline-flex cursor-pointer items-center justify-center rounded-[var(--control-radius)] text-sidebar-muted-foreground/80 focus-visible:outline-hidden ring-ring transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset data-[active=true]:bg-sidebar-row-selected data-[active=true]:text-sidebar-foreground [&>svg]:size-4",
      // apps/web's SidebarHeaderIconButton: touch gets a 3rem target past the 28px button.
      options.size === 7
        ? "size-7 before:absolute before:left-1/2 before:top-1/2 before:-z-10 before:size-[max(100%,3rem)] before:-translate-1/2 pointer-fine:before:hidden"
        : "size-8",
    );
}

const COLORS = ProjectIconColor.literals;

/** apps/web's deriveProjectIdentity: the monogram's colour is a hash of the project name. */
function projectColor(name: string): ProjectIconColor {
  const seed = name.normalize("NFKC").trim().toLocaleLowerCase("en-US") || "project";
  let index = 0;
  for (const glyph of seed) index = (index * 31 + (glyph.codePointAt(0) ?? 0)) % COLORS.length;
  return COLORS[index] ?? "blue";
}

/** apps/web's ProjectMonogram: an SVG tile so the two letters fit the 16px box exactly. */
function Monogram<M>(h: Html.H<M>, text: string, color: ProjectIconColor, size: number) {
  const single = Array.from(text).length === 1;
  return h.span
    .attr("aria-hidden", "true")
    .attr("data-slot", "project-monogram")
    .attr("style", `width:${size}px;height:${size}px`)
    .class("inline-flex shrink-0 items-center justify-center")
    .children(
      h
        .el("svg")
        .attrs({ viewBox: "0 0 16 16", width: String(size), height: String(size) })
        .attr("style", "background-color:color-mix(in srgb, currentColor 14%, transparent)")
        .attr(
          "class",
          `overflow-hidden rounded-[25%] font-mono select-none ${PROJECT_ICON_COLOR_CLASSES[color]}`,
        )
        .children(
          h
            .el("text")
            .attrs({
              x: "8",
              y: "10.8",
              "text-anchor": "middle",
              fill: "currentColor",
              "font-size": "8.25",
              "font-weight": "700",
              textLength: single ? "6" : "12",
              lengthAdjust: "spacingAndGlyphs",
              "text-rendering": "geometricPrecision",
            })
            .children(text),
        ),
    );
}

/** apps/web's ProjectFavicon: the project's icon file, its icon override, or a monogram. */
export function ProjectAvatar<M>(
  h: Html.H<M>,
  project: Pick<SidebarProject, "title" | "icon" | "faviconUrl"> | undefined,
  size = 16,
) {
  if (!project) return Monogram(h, "PR", "gray", size);
  if (project.icon) {
    return ProjectIcon(h, {
      title: project.title,
      size,
      icon:
        project.icon.kind === "lucide"
          ? {
              kind: "lucide",
              name: project.icon.value,
              color: (project.icon.color ?? "gray") as ProjectIconColor,
            }
          : project.icon.kind === "emoji"
            ? { kind: "emoji", emoji: project.icon.value }
            : {
                kind: "monogram",
                text: project.icon.value,
                color: (project.icon.color ?? "gray") as ProjectIconColor,
              },
    });
  }
  if (project.faviconUrl) {
    return h.img
      .attr("src", project.faviconUrl)
      .attr("alt", "")
      .attr("style", `width:${size}px;height:${size}px`)
      .class("shrink-0 rounded-[25%] object-contain");
  }
  return Monogram(h, projectMonogram(project.title), projectColor(project.title), size);
}

const OPENAI_PATH =
  "M252.794 108.802C289.191 99.0484 326.265 110.305 351.148 135.135C385.113 126.072 422.85 134.862 449.492 161.505C476.136 188.149 484.925 225.888 475.862 259.85V259.854C500.696 284.735 511.95 321.81 502.198 358.207C492.447 394.602 464.161 421.084 430.215 430.217C421.083 464.162 394.603 492.448 358.206 502.199C321.812 511.951 284.734 500.693 259.852 475.864C225.887 484.927 188.15 476.137 161.507 449.495C134.864 422.851 126.073 385.111 135.136 351.149C110.304 326.266 99.0496 289.192 108.801 252.795C118.552 216.4 146.84 189.918 180.784 180.785C189.917 146.841 216.396 118.553 252.794 108.802ZM374.292 407.145C374.292 411.271 372.092 415.086 368.517 417.148L283.723 466.102C302.487 480.585 327.555 486.459 352.217 479.852C386.997 470.532 410.068 439.312 410.555 405.006V317.717C410.555 315.08 409.125 312.621 406.843 311.303L374.292 292.509V407.145ZM251.868 415.897C248.296 417.959 243.893 417.959 240.317 415.897L155.526 366.942C152.366 390.436 159.811 415.08 177.866 433.136H177.863C203.325 458.594 241.896 462.962 271.85 446.232L347.449 402.586C349.735 401.268 351.148 398.8 351.148 396.163V358.579L251.868 415.897ZM368.602 220.628C366.319 219.309 363.474 219.318 361.191 220.637L328.641 239.431L427.921 296.749C431.496 298.811 433.697 302.627 433.697 306.752V404.661C455.622 395.654 473.244 376.881 479.851 352.218C489.169 317.442 473.668 281.85 444.201 264.274L368.602 220.628ZM177.303 206.34C155.377 215.348 137.756 234.122 131.148 258.783C121.832 293.561 137.331 329.153 166.799 346.727L242.398 390.373C244.68 391.692 247.525 391.684 249.807 390.366L282.357 371.572L183.078 314.253C179.504 312.189 177.303 308.375 177.303 304.251V206.34ZM259.849 279.145V331.858L305.5 358.213L351.15 331.858V279.145L305.5 252.789L259.849 279.145ZM327.276 144.9C308.512 130.418 283.445 124.543 258.782 131.15C224.002 140.471 200.931 171.691 200.445 205.995V293.286C200.445 295.923 201.875 298.381 204.158 299.7L236.707 318.493V203.856C236.707 199.731 238.909 195.916 242.483 193.853L327.276 144.9ZM433.137 177.867C407.675 152.407 369.103 148.038 339.149 164.769L263.55 208.415C261.265 209.734 259.852 212.202 259.852 214.838V252.423L359.132 195.105C362.703 193.041 367.108 193.041 370.682 195.105L455.473 244.06C458.635 220.567 451.189 195.922 433.135 177.867H433.137Z";

const CLAUDE_PATH =
  "m50.228 170.321 50.357-28.257.843-2.463-.843-1.361h-2.462l-8.426-.518-28.775-.778-24.952-1.037-24.175-1.296-6.092-1.297L0 125.796l.583-3.759 5.12-3.434 7.324.648 16.202 1.101 24.304 1.685 17.629 1.037 26.118 2.722h4.148l.583-1.685-1.426-1.037-1.101-1.037-25.147-17.045-27.22-18.017-14.258-10.37-7.713-5.25-3.888-4.925-1.685-10.758 7-7.713 9.397.649 2.398.648 9.527 7.323 20.35 15.75L94.817 91.9l3.889 3.24 1.555-1.102.195-.777-1.75-2.917-14.453-26.118-15.425-26.572-6.87-11.018-1.814-6.61c-.648-2.723-1.102-4.991-1.102-7.778l7.972-10.823L71.42 0 82.05 1.426l4.472 3.888 6.61 15.101 10.694 23.786 16.591 32.34 4.861 9.592 2.592 8.879.973 2.722h1.685v-1.556l1.36-18.211 2.528-22.36 2.463-28.776.843-8.1 4.018-9.722 7.971-5.25 6.222 2.981 5.12 7.324-.713 4.73-3.046 19.768-5.962 30.98-3.889 20.739h2.268l2.593-2.593 10.499-13.934 17.628-22.036 7.778-8.749 9.073-9.657 5.833-4.601h11.018l8.1 12.055-3.628 12.443-11.342 14.388-9.398 12.184-13.48 18.147-8.426 14.518.778 1.166 2.01-.194 30.46-6.481 16.462-2.982 19.637-3.37 8.88 4.148.971 4.213-3.5 8.62-20.998 5.184-24.628 4.926-36.682 8.685-.454.324.519.648 16.526 1.555 7.065.389h17.304l32.21 2.398 8.426 5.574 5.055 6.805-.843 5.184-12.962 6.611-17.498-4.148-40.83-9.721-14-3.5h-1.944v1.167l11.666 11.406 21.387 19.314 26.767 24.887 1.36 6.157-3.434 4.86-3.63-.518-23.526-17.693-9.073-7.972-20.545-17.304h-1.36v1.814l4.73 6.935 25.017 37.59 1.296 11.536-1.814 3.76-6.481 2.268-7.13-1.297-14.647-20.544-15.1-23.138-12.185-20.739-1.49.843-7.194 77.448-3.37 3.953-7.778 2.981-6.48-4.925-3.436-7.972 3.435-15.749 4.148-20.544 3.37-16.333 3.046-20.285 1.815-6.74-.13-.454-1.49.194-15.295 20.999-23.267 31.433-18.406 19.702-4.407 1.75-7.648-3.954.713-7.064 4.277-6.286 25.47-32.405 15.36-20.092 9.917-11.6-.065-1.686h-.583L44.07 198.125l-12.055 1.555-5.185-4.86.648-7.972 2.463-2.593 20.35-13.999-.064.065Z";

interface Glyph {
  readonly viewBox: string;
  readonly paths: ReadonlyArray<{ readonly d: string; readonly fillRule?: string }>;
  readonly fill: string;
}

function glyphFor(driver: string, dark: boolean): Glyph | null {
  if (driver === "codex" || driver === "openai") {
    return {
      viewBox: "100 100 411 411",
      paths: [{ d: OPENAI_PATH, fillRule: "evenodd" }],
      fill: "currentColor",
    };
  }
  if (driver === "claudeAgent") {
    return { viewBox: "0 0 256 257", paths: [{ d: CLAUDE_PATH }], fill: "#d97757" };
  }
  const icon = isProviderDriverKind(driver) ? providerClients.get(driver)?.icon : undefined;
  if (!icon) return null;
  return {
    viewBox: icon.viewBox,
    paths: icon.paths.map((path) => ({
      d: path.d,
      ...(path.fillRule ? { fillRule: path.fillRule } : {}),
    })),
    fill: dark ? icon.fill.dark : icon.fill.light,
  };
}

/** apps/web's ProviderInstanceIcon at sidebar size: the driver's logo, muted. */
export function ProviderGlyph<M>(h: Html.H<M>, driver: string | undefined, dark: boolean) {
  const glyph = driver === undefined ? null : glyphFor(driver, dark);
  if (glyph === null) return null;
  return h
    .el("svg")
    .attrs({
      viewBox: glyph.viewBox,
      width: "14",
      height: "14",
      preserveAspectRatio: "xMidYMid",
      fill: glyph.fill,
    })
    .attr("aria-hidden", "true")
    .attr("class", "pointer-events-none size-3.5 shrink-0 opacity-60")
    .children(
      glyph.paths.map((path, index) =>
        h
          .el("path")
          .key(String(index))
          .attrs({ d: path.d, ...(path.fillRule ? { "fill-rule": path.fillRule } : {}) }),
      ),
    );
}

/** apps/web's thread-action menu icons (threadActionMenu ICONS), by menu icon name. */
export const MENU_ICONS: Record<SidebarMenuIcon, LucideIconNode> = {
  branch: GitBranch,
  pin: Pin,
  "pin-off": PinOff,
  check: CircleCheck,
  clock: Clock,
  pencil: Pencil,
  refresh: RefreshCw,
  mail: MailOpen,
  folder: Folder,
  "folder-tree": FolderTree,
  "list-tree": ListTree,
  ungroup: Ungroup,
  fork: GitFork,
  timer: Timer,
  copy: Copy,
  hash: Hash,
  "message-square": MessageSquare,
  settings: Settings,
  archive: Archive,
  trash: Trash2,
  plus: MessageSquarePlus,
  "user-plus": UserPlus,
  "folder-plus": FolderPlus,
  "move-folder": Folder,
  "monitor-up": MonitorUp,
};

/** A menu row's 16px icon, or an empty slot that keeps labels aligned. */
export function MenuIcon<M>(h: Html.H<M>, icon: SidebarMenuIcon | undefined) {
  return icon === undefined
    ? h.span.class("inline-block size-4 shrink-0")
    : LucideIcon(h, MENU_ICONS[icon], { size: 16 });
}

/** `text` with each range in semibold foreground, as apps/web's HighlightedSearchText. */
function HighlightedText<M>(
  h: Html.H<M>,
  text: string,
  ranges: ReadonlyArray<SearchRange>,
  direction: TextDirection | undefined,
) {
  return h.bdi
    .class("min-w-0 truncate")
    .attr("dir", direction)
    .children(
      ...(ranges.length === 0
        ? [text]
        : splitSearchText(text, ranges).map((part) =>
            part.highlighted
              ? h.mark.class("bg-transparent font-semibold text-foreground").children(part.text)
              : part.text,
          )),
    );
}

/** apps/web's ThreadSearchMatchExcerpt: who wrote the matching message, then the excerpt. */
export function SearchMatchExcerpt<M>(
  h: Html.H<M>,
  m: Messages,
  match: {
    readonly source: "user" | "assistant" | undefined;
    readonly snippet: string;
    readonly query: string;
  },
) {
  const isUser = match.source === "user";
  // The excerpt reads in its own direction, so a right-to-left message keeps its word order.
  const highlighted = HighlightedText(
    h,
    match.snippet,
    findSearchTokenRanges(match.snippet, match.query),
    markdownProseDirection(match.snippet),
  );
  return h.span
    .class("flex min-w-0 gap-1")
    .children(
      match.source !== undefined &&
        h.span
          .class(isUser ? "shrink-0 text-info-foreground" : "shrink-0 text-success-foreground")
          .children(isUser ? m(msg("You:")) : m(msg("Agent:"))),
      highlighted,
    );
}

/** apps/web's SearchMatchHintLine: the field a row matched by, and its text. */
export function SearchMatchHintText<M>(h: Html.H<M>, m: Messages, hint: SearchMatchHint) {
  return h.span
    .class("flex min-w-0 gap-1")
    .children(
      h.span
        .class("shrink-0 text-muted-foreground/70")
        .children(m(msg`${{ label: searchMatchHintLabel(hint.field, m) }}:`)),
      HighlightedText(h, hint.text, hint.ranges, textDirection(hint.text)),
    );
}
