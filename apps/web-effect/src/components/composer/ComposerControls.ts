import type * as View from "effect/ui/View";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import {
  selectableProviderOptionChoices,
  serviceTierSpeed,
} from "@t3tools/client-runtime/model-traits";
import type { ProviderSkillSourceKind } from "@t3tools/client-runtime/providerSkills";
import {
  formatProviderUpdateRequiredNotice,
  providerUpdateChannelLags,
} from "@t3tools/client-runtime/providerUpdateRequiredModels";
import {
  MODEL_PICKER_JUMP_KEYBINDING_COMMANDS,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts/keybindings";
import { isProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ProviderOptionDescriptor } from "@t3tools/contracts/model";
import { PullRequestState } from "@t3tools/contracts/pullRequest";
import { physicalShortcutLetter } from "@t3tools/shared/keybindings";
import { shortcutLabelForCommand } from "../../lib/keybindings.ts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  markdownProseDirection,
  textDirection,
  type TextDirection,
} from "@t3tools/shared/textDirection";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import { composerModelMentionsToPlainText } from "@t3tools/client-runtime/composer-model-mentions";
import { msg, plural, part as gtPart } from "gt-i18n";
import type { Marked } from "@t3tools/client-runtime/errors";
import type { M as Messages } from "gt-i18n";
import { ReturnStashFocus } from "./stashFocus.ts";
import {
  Blocks,
  Check,
  ChevronRight,
  ChevronUp,
  Ellipsis,
  File,
  Folder,
  GitPullRequest,
  Lock,
  MessagesSquare,
  Package,
  PenLine,
  Search,
  Settings,
  ShieldCheck,
  ShieldOff,
  Star,
  UserRound,
  Workflow,
  Zap,
} from "lucide";

import type { ProviderModelOption } from "../../model.ts";
import {
  Badge,
  Button,
  InlineButton,
  Kbd,
  fileTypeIconStyle,
  Input,
  LucideIcon,
  type LucideIconNode,
  Menu,
  Popover,
  Tooltip,
  VirtualList,
} from "../../ui/index.ts";
import { ACTIVE_ITEM_FORCED_COLORS, PICKER_HIGHLIGHTED_FORCED_COLORS } from "../../ui/internal.ts";
import {
  isRuntimeModeValue,
  modelKey,
  RUNTIME_MODE_CONFIG,
  type ComposerMenuItem,
} from "../../domain/composer/composerLogic.ts";
import type {
  ComposerCatalogProvider,
  ModelFavorite,
  PickerTab,
  RuntimeModeValue,
  StashEntry,
} from "../../domain/composer/composerSchemas.ts";
import { Icons } from "../Icons.ts";
import { ComposerMessage } from "./composerState.ts";
import {
  describeEffort,
  effortBarHeights,
  lockedOut,
  pickerTabSelectable,
  splitDescriptors,
  visibleModelRows,
} from "./modelOptions.ts";
import { currentLocale } from "../../i18n/messages.ts";
import { ProviderIcon } from "./providerIcons.ts";
import { PullRequestStateGlyph } from "../pullRequest/presentation.ts";
import { MachineIcon } from "../settings/AgentsMachineIcon.ts";

type H = Html.H<ComposerMessage>;

/** apps/web's ComposerControl: the footer's text and icon buttons. */
export const COMPOSER_CONTROL =
  "relative inline-flex h-7 cursor-pointer select-none items-center gap-1.5 rounded-(--control-radius) border border-transparent px-2 text-base font-medium text-foreground/80 sm:text-sm outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-accent data-popup-open:text-foreground disabled:pointer-events-none disabled:opacity-64 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg]:text-muted-foreground [&_svg:not([class*='size-'])]:size-4.5 sm:[&_svg:not([class*='size-'])]:size-4";

/**
 * apps/web's ComposerControl at `size="xs"`: the resting phone composer's quieter controls.
 */
export const COMPOSER_CONTROL_XS =
  "relative inline-flex h-7 cursor-pointer select-none items-center gap-1 rounded-(--control-radius) border border-transparent px-1.75 text-sm font-normal text-foreground/70 outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-accent data-popup-open:text-foreground disabled:pointer-events-none disabled:opacity-64 sm:h-6 sm:text-xs dark:text-muted-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0";

/** apps/web's ghost icon button at the composer's `size-7`. */
export const COMPOSER_ICON_BUTTON =
  "relative inline-flex size-8 shrink-0 cursor-pointer select-none items-center justify-center rounded-(--control-radius) border border-transparent text-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64 sm:size-7 [&_svg]:pointer-events-none [&_svg]:text-muted-foreground";

/** apps/web's SharedTooltipTrigger on a composer control: `element` becomes the trigger. */
export const WithTooltip = (
  h: H,
  options: {
    readonly id: string;
    readonly label: string | View.Children<ComposerMessage, never>;
    readonly element: Tooltip.TriggerTarget<ComposerMessage>;
    readonly side?: "top" | "left";
    readonly sideOffset?: number;
  },
) =>
  Tooltip.Trigger(h, {
    key: `tooltip-${options.id}`,
    label: typeof options.label === "string" ? options.label : h.div.children(...options.label),
    side: options.side,
    sideOffset: options.sideOffset,
    render: (trigger) => trigger(options.element),
  });

const COLUMN_ROW =
  "flex h-8 w-full shrink-0 cursor-pointer items-center gap-2 rounded-sm px-2 text-left text-sm text-foreground outline-none hover:bg-foreground/[0.09] focus-visible:bg-foreground/[0.09]";

const MODE_ICONS = {
  "approval-required": Lock,
  "auto-accept-edits": PenLine,
  auto: ShieldCheck,
  "full-access": ShieldOff,
} as const;

export const RuntimeModeIcon = <M>(h: Html.H<M>, mode: RuntimeModeValue, size: number) =>
  LucideIcon(h, MODE_ICONS[mode], { size });

const isPullRequestState = Schema.is(PullRequestState);

const menuItemIcon = (
  h: H,
  m: Messages,
  item: ComposerMenuItem,
  providers: ReadonlyArray<ComposerCatalogProvider>,
) => {
  switch (item.kind) {
    case "path": {
      // apps/web's PierreEntryIcon: the file's type icon, folders and unknown types in lucide.
      const style = item.pathKind === "directory" ? null : fileTypeIconStyle(item.path, 16);
      return style !== null
        ? h.span.attr("aria-hidden", "true").attr("style", style).class("inline-block shrink-0")
        : LucideIcon(h, item.pathKind === "directory" ? Folder : File, { size: 16 }).attr(
            "class",
            "pointer-events-none size-4 shrink-0 text-muted-foreground",
          );
    }
    case "thread":
      return LucideIcon(h, MessagesSquare, { size: 16 }).attr(
        "class",
        "pointer-events-none size-4 shrink-0 text-secondary-label",
      );
    case "environment":
      return MachineIcon(h, item.machine, 16).attr(
        "class",
        "pointer-events-none size-4 shrink-0 text-secondary-label",
      );
    case "model": {
      const provider = providers.find((entry) => entry.instanceId === item.provider);
      return ProviderIcon(h, {
        driver: provider?.driver ?? item.provider,
        displayName: item.description,
        size: 16,
      });
    }
    // apps/web's resolvePullRequestState: the icon, tone and name follow the pull request's state.
    case "pull-request": {
      const state = item.pullRequest.state;
      return isPullRequestState(state)
        ? PullRequestStateGlyph(h, { state, isDraft: item.pullRequest.isDraft }, m)
        : LucideIcon(h, GitPullRequest, { size: 16 }).attr(
            "class",
            "pointer-events-none size-4 shrink-0 text-[#828dfb]",
          );
    }
    default:
      return null;
  }
};

const SKILL_PREFIX = "/skill:";

const DESCRIPTION_CLASS = "min-w-0 flex-1 truncate text-left text-xs text-muted-foreground";

const DescriptionMessage = UiSchema.TaggedEnum({
  MeasuredDescription: { truncated: Schema.Boolean },
  DismissedDescription: {},
  RestoredDescription: {},
});
type DescriptionMessage = typeof DescriptionMessage.Type;

/**
 * Keeps a row the keys highlighted in view (a row the pointer landed on stays put) and reports
 * whether its description is cut off. Scrolling the menu, the pointer leaving the row, or a modal
 * making it inert dismisses the tooltip; the tooltip is in the top layer, so the modal would not
 * hide it. The pointer coming back reopens it.
 */
export const TrackHighlightedDescription = Mount.makeStream(
  "t3/ComposerTrackHighlightedDescription",
  { args: { hovered: Schema.Boolean } },
  (node: HTMLElement, { hovered }) =>
    Stream.callback<DescriptionMessage>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const list = node.closest<HTMLElement>('[role="listbox"]');
          const row = node.closest<HTMLElement>('[role="option"]');
          if (!hovered) row?.scrollIntoView({ block: "nearest" });
          // Keeping the highlighted row in view must not close the tooltip it just opened.
          const highlightScrollTop = list?.scrollTop ?? null;
          const measure = () =>
            Queue.offerUnsafe(
              queue,
              DescriptionMessage.MeasuredDescription({
                truncated: node.scrollWidth > node.clientWidth,
              }),
            );
          measure();
          // The composer resizing can cut the description off, or show it whole again.
          // A pop-out's own window reports its resizes; the main window's reports them late.
          const resize = new (node.ownerDocument.defaultView ?? window).ResizeObserver(measure);
          resize.observe(node);
          const dismiss = () => Queue.offerUnsafe(queue, DescriptionMessage.DismissedDescription());
          const restore = () => Queue.offerUnsafe(queue, DescriptionMessage.RestoredDescription());
          // Results that arrive after focus left the prompt and the menu open no tooltip.
          const active = node.ownerDocument.activeElement;
          const ownFocus =
            active !== null &&
            (list?.contains(active) === true ||
              (active.closest("[data-composer-prompt]") !== null &&
                active.closest('[data-workspace-area="composer"]') ===
                  node.closest('[data-workspace-area="composer"]')));
          if (!ownFocus) dismiss();
          const onScroll = () => {
            if (list?.scrollTop !== highlightScrollTop) dismiss();
          };
          const observer = new MutationObserver(() => {
            if (node.closest('[aria-hidden="true"], [inert]')) dismiss();
          });
          observer.observe(node.ownerDocument.body, {
            subtree: true,
            attributes: true,
            attributeFilter: ["aria-hidden", "inert"],
          });
          list?.addEventListener("scroll", onScroll);
          row?.addEventListener("mouseenter", restore);
          row?.addEventListener("mouseleave", dismiss);
          return () => {
            resize.disconnect();
            observer.disconnect();
            list?.removeEventListener("scroll", onScroll);
            row?.removeEventListener("mouseenter", restore);
            row?.removeEventListener("mouseleave", dismiss);
          };
        }),
        (cleanup) => Effect.sync(cleanup),
      ),
    ),
);

/**
 * apps/web's command-menu description tooltip: the highlighted row's description, shown at once
 * while it is cut off. Keyed by the row, so a new highlight starts undismissed.
 */
const DescriptionTooltip = Html.component({
  name: "ComposerDescriptionTooltip",
  props: Schema.Struct({ hovered: Schema.Boolean }),
  model: Schema.Struct({ truncated: Schema.Boolean, dismissed: Schema.Boolean }),
  message: DescriptionMessage,
  restore: false,
}).make({
  init: () => ({ truncated: false, dismissed: false }),
  update: {
    MeasuredDescription: ($, { truncated }) => $.evolve({ truncated }),
    DismissedDescription: ($) => $.evolve({ dismissed: true }),
    RestoredDescription: ($) => $.evolve({ dismissed: false }),
  },
  parts: (p, model) => {
    const anchorId = p.id("anchor");
    const anchor = p.part(["span"], (b) =>
      b.attr("id", anchorId).onMount(TrackHighlightedDescription({ hovered: p.props.hovered })),
    );
    return p.child(Tooltip.Root, {
      props: {
        open: model.truncated && !model.dismissed,
        side: "top",
        sideOffset: 4,
        anchor: anchorId,
      },
      onEmit: (event) =>
        event._tag === "RequestedClose" ? DescriptionMessage.DismissedDescription() : undefined,
      parts: (tooltip) => ({ ...tooltip, anchor }),
    });
  },
});

const HighlightedDescription = (h: H, id: string, description: string, hovered: boolean) =>
  DescriptionTooltip(h, {
    key: `description-${id}`,
    props: { hovered },
    view: (tooltip) =>
      h.span
        .class("contents")
        .children(
          tooltip.anchor(h.span.class(DESCRIPTION_CLASS)).children(description),
          Tooltip.Content(h, tooltip, { children: [description] }),
        ),
  });

/**
 * The `@`, `/`, `$` and `#` suggestions: apps/web's command menu, a drawer attached to the top of
 * the composer. The prompt keeps focus and drives the highlight, so it is a plain listbox.
 */
/** The model picker rail's selected provider, which Left or Shift+Tab in the search focuses. */
export const ModelPickerRailRef = Html.ref("ComposerModelPickerRail", "button");

/**
 * apps/web ComposerCommandMenu: a press outside the drawer and the composer around it closes the
 * drawer, as Escape does. The drawer's parent is the composer surface, which holds the prompt.
 */
export const DismissOnOutsidePointer = Mount.makeStream(
  "DismissOnOutsidePointer",
  { args: {} },
  (node: HTMLElement) =>
    Stream.callback<void>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const owner = node.ownerDocument;
          const surface = node.parentElement ?? node;
          const onPointerDown = (event: PointerEvent) => {
            if (!event.composedPath().includes(surface)) Queue.offerUnsafe(queue, undefined);
          };
          owner.addEventListener("pointerdown", onPointerDown, true);
          return () => owner.removeEventListener("pointerdown", onPointerDown, true);
        }),
        (release) => Effect.sync(release),
      ).pipe(Effect.andThen(Effect.never)),
    ),
);

export const SuggestionDrawer = (
  h: H,
  options: {
    readonly m: Messages;
    readonly label: string;
    readonly items: ReadonlyArray<ComposerMenuItem>;
    readonly index: number;
    readonly hovered: boolean;
    readonly empty: string;
    readonly providers: ReadonlyArray<ComposerCatalogProvider>;
  },
) =>
  h.div
    .attr("data-slot", "composer-command-menu")
    .class(
      "absolute inset-x-[22px] bottom-[calc(100%-1rem-1px)] z-0 flex max-h-72 flex-col overflow-hidden rounded-t-2xl border border-border bg-surface-raised/65 pb-[calc(1rem+1px)] shadow-[0_16px_40px_-18px_rgb(0_0_0/55%)] backdrop-blur-xl",
    )
    .children(
      options.items.length === 0
        ? h.div
            .attr("role", "listbox")
            .attr("aria-label", options.label)
            .class("min-h-0 p-2")
            .children(
              h.p.class("px-3 pt-1.5 pb-5 text-xs text-secondary-label").children(options.empty),
            )
        : // apps/web virtualizes the rows: hundreds of skills would otherwise lag every key press.
          VirtualList.Root(h, {
            key: "suggestion-rows",
            props: {
              keys: options.items.map((item) => item.id),
              itemSize: 28,
              initialCount: 12,
              overscan: 6,
              keepRange: [options.index, options.index + 1],
              scrollTo: {
                target: VirtualList.ScrollTarget.Index({ index: options.index }),
                align: "nearest",
                id: options.items[options.index]?.id ?? "",
              },
            },
            view: (list) =>
              VirtualList.Viewport(h, list)
                .class("p-2")
                .children(
                  VirtualList.List(h, list)
                    .attr("role", "listbox")
                    .attr("aria-label", options.label)
                    .children(
                      list.items.map((idx) =>
                        list.item({
                          element: SuggestionRow(h, options, options.items[idx]!, idx),
                          index: idx,
                        }),
                      ),
                    ),
                ),
          }),
    );

const SuggestionRow = (
  h: H,
  options: Parameters<typeof SuggestionDrawer>[1],
  item: ComposerMenuItem,
  idx: number,
) =>
  h.div
    .key(item.id)
    .attr("role", "option")
    .attr("aria-selected", idx === options.index ? "true" : "false")
    .attr("aria-label", `${item.label} ${item.description}`.trim())
    .attr("data-composer-item-id", item.id)
    .class(
      "flex min-h-7 cursor-pointer select-none items-center gap-2 rounded-lg px-2 py-1.5 text-sm outline-none",
      idx === options.index ? `bg-accent text-accent-foreground ${ACTIVE_ITEM_FORCED_COLORS}` : "",
    )
    .on("pointerenter", ComposerMessage.HoveredMenuItem({ index: idx }))
    .on("click", ComposerMessage.PickedMenuItem({ id: item.id }))
    .children(
      menuItemIcon(h, options.m, item, options.providers),
      h.span.class("flex min-w-0 flex-1 items-center gap-2").children(
        h.span
          .class("min-w-0 max-w-[45%] shrink-0 truncate font-sans text-xs font-medium")
          .children(
            // apps/web mutes the `/skill:` prefix before the skill's name.
            item.kind === "skill" && item.label.startsWith(SKILL_PREFIX)
              ? [
                  h.span.key("prefix").class("text-secondary-label").children(SKILL_PREFIX),
                  item.label.slice(SKILL_PREFIX.length),
                ]
              : item.label,
          ),
        idx === options.index && item.description !== ""
          ? HighlightedDescription(h, item.id, item.description, options.hovered)
          : h.span.class(DESCRIPTION_CLASS).children(item.description),
        item.kind === "skill" && SkillSourceBadge(h, options.m, item.source, item.sourceSuffix),
      ),
    );

const SKILL_SOURCE_ICON: Record<ProviderSkillSourceKind, LucideIconNode> = {
  app: Blocks,
  repo: Folder,
  project: Folder,
  personal: UserRound,
  system: Settings,
  other: Package,
};

const SKILL_SOURCE_LABEL: Record<
  ProviderSkillSourceKind,
  { readonly label: Marked; readonly skillLabel: string }
> = {
  app: { label: msg({ context: "skill source badge" })`App`, skillLabel: msg("App Skill") },
  repo: { label: msg({ context: "skill source badge" })`Repo`, skillLabel: msg("Repo Skill") },
  project: {
    label: msg({ context: "skill source badge" })`Project`,
    skillLabel: msg("Project Skill"),
  },
  personal: {
    label: msg({ context: "skill source badge" })`Personal`,
    skillLabel: msg("Personal Skill"),
  },
  system: {
    label: msg({ context: "skill source badge" })`System`,
    skillLabel: msg("System Skill"),
  },
  other: {
    label: msg({ context: "skill source badge" })`Provider`,
    skillLabel: msg("Provider Skill"),
  },
};

/** apps/web's SkillSourceBadge. */
const SkillSourceBadge = (h: H, m: Messages, kind: ProviderSkillSourceKind, withSuffix: boolean) =>
  Badge(h, { variant: "secondary" })
    .class("ms-auto")
    .children(
      LucideIcon(h, SKILL_SOURCE_ICON[kind], { size: 12 }).attr("class", "text-current"),
      m(withSuffix ? SKILL_SOURCE_LABEL[kind].skillLabel : SKILL_SOURCE_LABEL[kind].label),
    );

// Tailwind reads whole class names from the source, so each mode's preview selector is spelled out.
const PERMISSION_PREVIEW: Record<RuntimeModeValue, string> = {
  "approval-required":
    "group-has-[[data-permission-mode=approval-required][data-highlighted]]/permissions:grid",
  "auto-accept-edits":
    "group-has-[[data-permission-mode=auto-accept-edits][data-highlighted]]/permissions:grid",
  auto: "group-has-[[data-permission-mode=auto][data-highlighted]]/permissions:grid",
  "full-access":
    "group-has-[[data-permission-mode=full-access][data-highlighted]]/permissions:grid",
};

const permissionPreview = <M>(
  h: Html.H<M>,
  m: Messages,
  key: string,
  mode: RuntimeModeValue,
  current: boolean,
  className: string,
  reason: string | undefined,
) =>
  h.div
    .key(key)
    .class("col-start-1 row-start-1 gap-0.5", className)
    .children(
      h.span
        .class(current ? "text-sm text-foreground" : "text-sm text-muted-foreground")
        .children(m(RUNTIME_MODE_CONFIG[mode].label)),
      // Two lines reserved so the menu does not shift while you preview modes.
      h.span
        .class("min-h-8 text-xs leading-4 text-muted-foreground")
        .children(reason ?? m(RUNTIME_MODE_CONFIG[mode].description)),
    );

/** Why each unavailable mode can't be picked: the policy refuses it, or the provider can't run it here. */
export type RuntimeModeReasons = Partial<Record<RuntimeModeValue, string>>;

/**
 * apps/web's ComposerPermissionsSection: the modes as one segmented row, the shown one named below.
 * Hovering or focusing a mode previews its name and description; the menu marks that mode
 * highlighted, so the preview follows it in CSS.
 */
export const PermissionsSection = <M>(
  h: Html.H<M>,
  menu: Menu.MenuParts,
  options: {
    readonly m: Messages;
    readonly mode: RuntimeModeValue;
    readonly modes: ReadonlyArray<RuntimeModeValue>;
    readonly reasons?: RuntimeModeReasons | undefined;
  },
) =>
  h.div
    .attr("data-composer-permissions", "true")
    .class("group/permissions grid w-72 gap-1.5 px-2 py-1.5")
    .children(
      h.div
        .class("text-xs font-medium text-muted-foreground")
        .children(options.m(msg("Permissions"))),
      menu
        .radioGroup(h.div)
        .attr("aria-label", options.m(msg("Permissions")))
        .class("flex rounded-lg bg-input/40 p-0.5")
        .children(
          options.modes.map((mode) =>
            menu
              .radioItem({
                element: h.div
                  .key(mode)
                  .class(
                    "flex h-6 flex-1 cursor-pointer items-center justify-center text-muted-foreground outline-none first:rounded-l-md last:rounded-r-md data-disabled:cursor-not-allowed data-disabled:opacity-40 data-checked:bg-input/72 data-checked:text-foreground data-highlighted:text-foreground not-data-checked:data-highlighted:bg-accent forced-colors:data-checked:outline-2 forced-colors:data-checked:outline-solid forced-colors:data-checked:-outline-offset-2",
                  ),
                value: mode,
                closeOnClick: true,
              })
              .ref(PermissionModeRef.at(mode))
              .attr("data-permission-mode", mode)
              .attr("aria-label", options.m(RUNTIME_MODE_CONFIG[mode].label))
              .attr("aria-description", options.reasons?.[mode])
              .children(RuntimeModeIcon(h, mode, 14)),
          ),
        ),
      h.div
        .attr("aria-hidden", "true")
        .class("grid")
        .children(
          permissionPreview(
            h,
            options.m,
            "shown",
            options.mode,
            true,
            "grid group-has-[[data-highlighted]]/permissions:hidden",
            options.reasons?.[options.mode],
          ),
          options.modes.map((mode) =>
            permissionPreview(
              h,
              options.m,
              mode,
              mode,
              mode === options.mode,
              `hidden ${PERMISSION_PREVIEW[mode]}`,
              options.reasons?.[mode],
            ),
          ),
        ),
    );

export const permissionItems = (
  m: Messages,
  modes: ReadonlyArray<RuntimeModeValue>,
  current: RuntimeModeValue,
  reasons?: RuntimeModeReasons,
) =>
  modes.map((mode) => ({
    value: mode,
    label: m(RUNTIME_MODE_CONFIG[mode].label),
    checked: mode === current,
    ...(reasons?.[mode] === undefined ? {} : { disabled: true }),
  }));

const pickRuntimeMode = (value: string) =>
  isRuntimeModeValue(value) ? ComposerMessage.PickedRuntimeMode({ runtimeMode: value }) : undefined;

/** The permissions chip, shown in the footer only while the mode differs from the default. */
export const PermissionsChip = (
  h: H,
  options: {
    readonly m: Messages;
    readonly open: boolean;
    readonly mode: RuntimeModeValue;
    readonly modes: ReadonlyArray<RuntimeModeValue>;
    /**
     * apps/web's CompactComposerControlsMenu: where the footer is too narrow for the chip, an
     * ellipsis menu holds the permissions instead. The view shows one or the other by width.
     */
    readonly overflow?: boolean;
    /**
     * apps/web's collapsed accessDisplay "icon": the resting phone composer's `xs` chip names its
     * mode only to screen readers.
     */
    readonly iconOnly?: boolean;
    /**
     * apps/web's icon-only footer block: the label leaves the flow but keeps its width, so the
     * footer's measurement knows when it fits again.
     */
    readonly compact?: boolean;
    /** The mode differs from the user's default, so the icon takes the label's color. */
    readonly emphasized?: boolean;
    readonly reasons?: RuntimeModeReasons | undefined;
  },
) =>
  Menu.Root(h, {
    key: options.overflow === true ? "overflow" : "permissions",
    props: {
      open: options.open,
      side: "top",
      align: "start",
      items: permissionItems(options.m, options.modes, options.mode, options.reasons),
    },
    onEmit: Menu.events(h, {
      onOpen: () =>
        ComposerMessage.RequestedOpenPanel({
          panel: options.overflow === true ? "overflow" : "runtime",
        }),
      onClose: (reason) =>
        ComposerMessage.ClosedComposerMenu({
          refocus: reason === "escape-key" || reason === "item-press",
        }),
      onPick: pickRuntimeMode,
    }),
    view: (menu) =>
      h.div.class("contents").children(
        options.overflow === true
          ? menu
              .trigger({ element: h.button.attr("type", "button") })
              .attr("aria-label", options.m(msg("More composer controls")))
              .class(COMPOSER_ICON_BUTTON, "shrink-0")
              .children(LucideIcon(h, Ellipsis, { size: 16 }))
          : WithTooltip(h, {
              id: "permissions",
              label: options.m(
                msg`Permissions: ${{ mode: options.m(RUNTIME_MODE_CONFIG[options.mode].label) }}. ${{ description: options.m(RUNTIME_MODE_CONFIG[options.mode].description) }}`,
              ),
              element: menu
                .trigger({ element: h.button.attr("type", "button") })
                .attr(
                  "aria-label",
                  options.m(
                    msg`Permissions: ${{ mode: options.m(RUNTIME_MODE_CONFIG[options.mode].label) }}`,
                  ),
                )
                .class(options.iconOnly === true ? COMPOSER_CONTROL_XS : COMPOSER_CONTROL, "ps-1.5")
                .children(
                  options.iconOnly === true
                    ? RuntimeModeIcon(h, options.mode, 12).attr(
                        "class",
                        options.emphasized === true ? "size-3 text-current" : "size-3",
                      )
                    : RuntimeModeIcon(h, options.mode, 16),
                  options.iconOnly === true
                    ? h.span
                        .class("sr-only")
                        .children(options.m(RUNTIME_MODE_CONFIG[options.mode].label))
                    : h.span
                        .attr("data-composer-control-label", "true")
                        .class(
                          options.compact === true &&
                            "pointer-events-none invisible absolute w-max max-w-none",
                        )
                        .children(options.m(RUNTIME_MODE_CONFIG[options.mode].label)),
                ),
            }),
        Menu.Popup(h, menu).children(PermissionsSection(h, menu, options)),
      ),
  });

const ProviderRail = (
  h: H,
  options: {
    readonly m: Messages;
    readonly providers: ReadonlyArray<ComposerCatalogProvider>;
    /** Null while a search spans every provider. */
    readonly selected: PickerTab | null;
    /** The locked thread's driver; other drivers' tiles are disabled, after the rest. */
    readonly lockedDriver: string | null;
    readonly awaitsWorktree: boolean;
    /** The provider whose selected model it no longer lists, so its tile stays selectable. */
    readonly unavailableProvider: ProviderInstanceId | null;
  },
) => {
  const usable = (provider: ComposerCatalogProvider) =>
    options.lockedDriver === null || provider.driver === options.lockedDriver;
  // apps/web's isProviderInstancePickerVisible: providers turned off in settings have no tile.
  const visible = options.providers.filter((provider) => provider.enabled);
  const entries: ReadonlyArray<{
    readonly id: PickerTab;
    readonly label: string;
    readonly disabledLabel: string | null;
  }> = [
    { id: "favorites", label: options.m(msg("Favorites")), disabledLabel: null },
    ...[...visible.filter(usable), ...visible.filter((provider) => !usable(provider))].map(
      (provider) => {
        // apps/web's ModelPickerSidebarItem: a provider that isn't ready says why.
        const unavailable =
          provider.pickerReady || provider.unavailableLabel === undefined
            ? null
            : options.m(provider.unavailableLabel);
        const locked = usable(provider)
          ? null
          : options.awaitsWorktree
            ? worktreeWaitLabel(options.m, provider.displayName)
            : options.m(
                msg`${{ provider: provider.displayName }} is unavailable in this thread. Start a new thread to switch providers.`,
              );
        return {
          id: provider.instanceId,
          label: unavailable ?? locked ?? provider.displayName,
          disabledLabel:
            locked !== null || !pickerTabSelectable(provider, options.unavailableProvider)
              ? (unavailable ?? locked)
              : null,
        };
      },
    ),
  ];
  const selectedIndex = Math.max(
    0,
    entries.findIndex((entry) => entry.id === options.selected),
  );
  // The favorites tile and its divider sit above the providers (44px tiles, 4px gaps, 5px rule).
  const indicatorTop = 4 + 6 + selectedIndex * 40 + (selectedIndex > 0 ? 5 : 0);
  return h.div
    .attr("role", "toolbar")
    .attr("aria-orientation", "vertical")
    .attr("aria-label", options.m(msg("Providers")))
    .attr("data-model-picker-sidebar", "true")
    .class("w-11 shrink-0 overflow-y-auto bg-muted/30 [scrollbar-width:none]")
    .children(
      h.div.class("relative flex min-h-full flex-col gap-1 p-1").children(
        h.div
          .attr("data-model-picker-selected-indicator", "true")
          .class(
            "pointer-events-none absolute right-1 z-10 h-5 w-0.75 rounded-full bg-primary transition-[top] duration-200 ease-out forced-colors:bg-[Highlight] motion-reduce:transition-none",
          )
          .attr("style", `top:${indicatorTop}px`),
        entries.flatMap((entry, index) => {
          const provider = options.providers.find((p) => p.instanceId === entry.id);
          const tile = h.div.key(entry.id).children(
            WithTooltip(h, {
              id: `rail:${entry.id}`,
              label: entry.disabledLabel ?? entry.label,
              side: "left",
              sideOffset: 8,
              element: (index === selectedIndex ? h.button.ref(ModelPickerRailRef) : h.button)
                .attr("type", "button")
                .attr("aria-label", entry.label)
                .attr("aria-pressed", entry.id === options.selected ? "true" : "false")
                .attr("aria-disabled", entry.disabledLabel === null ? undefined : "true")
                .class(
                  "relative isolate flex aspect-square w-full cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-foreground/10 focus-visible:bg-foreground/10 focus-visible:outline-none aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-transparent",
                )
                .on("click", () =>
                  entry.disabledLabel === null
                    ? ComposerMessage.SelectedPickerProvider({ provider: entry.id })
                    : undefined,
                )
                .children(
                  provider
                    ? ProviderIcon(h, {
                        driver: provider.driver,
                        displayName: provider.displayName,
                        size: 20,
                      })
                    : LucideIcon(h, Star, { size: 20 }).attr(
                        "class",
                        "pointer-events-none size-5 shrink-0 fill-current",
                      ),
                ),
            }),
          );
          return index === 0
            ? [
                tile,
                h.div.key("divider").attr("aria-hidden", "true").class("border-b border-border/70"),
              ]
            : [tile];
        }),
      ),
    );
};

type SelectDescriptor = Extract<ProviderOptionDescriptor, { type: "select" }>;

/**
 * apps/web's moveBetweenRows: Up and Down step through the column's rows, and a typed letter
 * jumps to the next level starting with it. The letter as typed goes first, so a translated level
 * is found by its own first letter; a layout with no Latin letter on the key then uses the key's
 * position. Capture, so the popup's own arrow keys never see a move.
 */
const MoveBetweenEffortRows = Mount.make(
  "MoveBetweenEffortRows",
  { args: {} },
  (node: HTMLElement) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const onKeyDown = (event: KeyboardEvent) => {
          const arrow = event.key === "ArrowDown" || event.key === "ArrowUp";
          if (
            !arrow &&
            (event.key.length !== 1 ||
              event.key.trim() === "" ||
              event.ctrlKey ||
              event.altKey ||
              event.metaKey ||
              event.isComposing)
          )
            return;
          const rows = Array.from(
            node.querySelectorAll<HTMLButtonElement>("[data-effort-row]:not(:disabled)"),
          );
          const index = rows.findIndex((row) => row === node.ownerDocument.activeElement);
          const nextLevel = (key: string) =>
            [...rows.slice(index + 1), ...rows.slice(0, index + 1)].find((row) =>
              row.dataset.effortLevel?.toLowerCase().startsWith(key.toLowerCase()),
            );
          // apps/web's surfaceShortcutKey: AltGr text stays text.
          const physical =
            event.getModifierState("AltGraph") && !/^[a-z0-9]$/i.test(event.key)
              ? null
              : (physicalShortcutLetter(event.key, event.code) ?? event.key.toLowerCase());
          const next = arrow
            ? rows[
                Math.min(rows.length - 1, Math.max(0, index + (event.key === "ArrowDown" ? 1 : -1)))
              ]
            : (nextLevel(event.key) ?? nextLevel(physical ?? event.key));
          if (!next) return;
          event.preventDefault();
          event.stopPropagation();
          next.focus();
          next.scrollIntoView({ block: "nearest" });
        };
        node.addEventListener("keydown", onKeyDown, true);
        return onKeyDown;
      }),
      (onKeyDown) => Effect.sync(() => node.removeEventListener("keydown", onKeyDown, true)),
    ).pipe(Effect.as(Component.noop)),
);

/** The effort column's one tab stop, which Right arrow from the model search focuses. */
export const EffortTabStopRef = Html.ref("ComposerEffortTabStop", "button");

const selectRows = (h: H, descriptor: SelectDescriptor, defaultLabel: string, tabStop = false) => {
  const current =
    descriptor.currentValue ?? descriptor.options.find((option) => option.isDefault)?.id;
  const choices = selectableProviderOptionChoices(descriptor);
  // apps/web's focusEffort: the selected level, else the first.
  const stopId = tabStop
    ? (choices.find((option) => option.id === current) ?? choices[0])?.id
    : undefined;
  return h.div
    .key(descriptor.id)
    .attr("role", "radiogroup")
    .attr("aria-label", descriptor.label)
    .class("flex flex-col gap-0.5")
    .children(
      choices.map((option) => {
        const row = (option.id === stopId ? h.button.ref(EffortTabStopRef) : h.button)
          .key(option.id)
          .attr("type", "button")
          .attr("role", "radio")
          .attr("aria-checked", option.id === current ? "true" : "false")
          .attr("data-effort-row", "true")
          .attr("data-effort-level", option.label)
          .class(COLUMN_ROW)
          .on("click", ComposerMessage.SelectedModelOption({ id: descriptor.id, value: option.id }))
          .children(
            h.span.class("min-w-0 flex-1 truncate").children(option.label),
            // The selected default says so to screen readers only; its check already shows it.
            option.isDefault &&
              h.span
                .class(option.id === current ? "sr-only" : "text-xs text-muted-foreground/70")
                .children(defaultLabel),
            option.id === current &&
              LucideIcon(h, Check, { size: 14 }).attr(
                "class",
                "pointer-events-none size-3.5 shrink-0",
              ),
          );
        // apps/web: the column is too narrow to print a level's description, so hover shows it.
        return option.description
          ? Tooltip.Trigger(h, {
              key: `effort-${descriptor.id}-${option.id}`,
              label: option.description,
              side: "right",
              popupClass: "max-w-56",
              render: (trigger) => trigger(row),
            })
          : row;
      }),
    );
};

type BooleanDescriptor = Extract<ProviderOptionDescriptor, { type: "boolean" }>;

/** apps/web's EffortRows for a reasoning switch: On and Off as the column's levels. */
const booleanRows = (h: H, m: Messages, descriptor: BooleanDescriptor, tabStop = false) => {
  const onLabel = m(msg({ context: "option state" })`On`);
  const offLabel = m(msg({ context: "option state" })`Off`);
  return h.div
    .key(descriptor.id)
    .attr("role", "radiogroup")
    .attr("aria-label", descriptor.label)
    .class("flex flex-col gap-0.5")
    .children(
      ([true, false] as const).map((value) => {
        const selected = (descriptor.currentValue === true) === value;
        return (tabStop && selected ? h.button.ref(EffortTabStopRef) : h.button)
          .key(String(value))
          .attr("type", "button")
          .attr("role", "radio")
          .attr("aria-checked", selected ? "true" : "false")
          .attr("data-effort-row", "true")
          .attr("data-effort-level", value ? onLabel : offLabel)
          .class(COLUMN_ROW)
          .on("click", ComposerMessage.SelectedModelOption({ id: descriptor.id, value }))
          .children(
            h.span.class("min-w-0 flex-1 truncate").children(value ? onLabel : offLabel),
            selected &&
              LucideIcon(h, Check, { size: 14 }).attr(
                "class",
                "pointer-events-none size-3.5 shrink-0",
              ),
          );
      }),
    );
};

/** apps/web's ComposerEffortColumn: the reasoning levels, then the model's other options. */
const EffortColumn = (
  h: H,
  options: {
    readonly m: Messages;
    readonly descriptors: ReadonlyArray<ProviderOptionDescriptor>;
    /** Null for a model its provider no longer lists, whose name would mislead. */
    readonly modelLabel: string | null;
  },
) => {
  const { effort, others } = splitDescriptors(options.descriptors);
  const heading =
    effort?.label ??
    (others.length > 0
      ? options.m(msg({ context: "heading for model options" })`Options`)
      : options.m(msg({ context: "heading for reasoning effort levels" })`Effort`));
  const defaultLabel = options.m(msg({ context: "marks the default option" })`Default`);
  // Without reasoning levels, the first other level takes the tab stop, else the first switch.
  const firstSelect = others.findIndex((descriptor) => descriptor.type === "select");
  const stopAt = effort ? -1 : firstSelect >= 0 ? firstSelect : 0;
  return h.div
    .attr("data-model-picker-effort", "true")
    .class("flex min-h-0 w-48 shrink-0 flex-col border-l border-border/70 bg-muted/40")
    .children(
      h.div
        .class("shrink-0 px-3 pt-2.5")
        .children(
          h.div
            .class(
              "flex h-8.25 -translate-y-px items-center gap-2 border-b border-border/70 pb-1.5 text-sm",
            )
            .children(
              h.span.class("text-muted-foreground").children(heading),
              options.modelLabel !== null &&
                h.span
                  .class("ms-auto min-w-0 truncate text-xs text-muted-foreground")
                  .children(options.modelLabel),
            ),
        ),
      h.div
        .class(
          "flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto overscroll-contain px-2 pt-2.5 pb-1.5",
        )
        .onMount(MoveBetweenEffortRows({}))
        .children(
          !effort && others.length === 0
            ? h.div
                .class("flex h-8 items-center px-2 text-sm text-muted-foreground")
                .children(options.m(msg("No effort levels")))
            : [
                effort?.type === "select"
                  ? selectRows(h, effort, defaultLabel, true)
                  : effort?.type === "boolean"
                    ? booleanRows(h, options.m, effort, true)
                    : null,
                others.length > 0 &&
                  h.div
                    .key("others")
                    .class(
                      "flex flex-col gap-0.5",
                      effort ? "mt-1 border-t border-border/70 pt-1" : "",
                    )
                    .children(
                      others.map((descriptor, index) =>
                        descriptor.type === "select"
                          ? h.div
                              .key(descriptor.id)
                              .children(
                                h.div
                                  .class(
                                    "px-2 pt-1.5 pb-1 text-xs font-medium text-muted-foreground",
                                  )
                                  .children(descriptor.label),
                                selectRows(h, descriptor, defaultLabel, stopAt === index),
                              )
                          : (stopAt === index ? h.button.ref(EffortTabStopRef) : h.button)
                              .key(descriptor.id)
                              .attr("type", "button")
                              .attr("role", "switch")
                              .attr(
                                "aria-checked",
                                descriptor.currentValue === true ? "true" : "false",
                              )
                              .attr("aria-label", descriptor.label)
                              .attr("data-effort-row", "true")
                              .class(COLUMN_ROW, "h-auto py-1")
                              .on(
                                "click",
                                ComposerMessage.SelectedModelOption({
                                  id: descriptor.id,
                                  value: descriptor.currentValue !== true,
                                }),
                              )
                              .children(
                                h.span
                                  .class("flex min-w-0 flex-1 flex-col")
                                  .children(
                                    h.span
                                      .class("truncate text-xs text-muted-foreground")
                                      .children(descriptor.label),
                                    h.span
                                      .class("truncate")
                                      .children(
                                        descriptor.currentValue === true
                                          ? options.m(msg({ context: "option state" })`On`)
                                          : options.m(msg({ context: "option state" })`Off`),
                                      ),
                                  ),
                              ),
                      ),
                    ),
              ],
        ),
    );
};

const FOOTER_SEGMENT =
  "flex h-6 cursor-pointer items-center justify-center gap-1 px-2 text-xs text-muted-foreground outline-none first:rounded-l-md last:rounded-r-md hover:text-foreground aria-checked:bg-input/72 aria-pressed:bg-input/72 aria-checked:text-foreground aria-pressed:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring forced-colors:aria-checked:outline-2 forced-colors:aria-checked:outline-solid forced-colors:aria-checked:-outline-offset-2 forced-colors:aria-pressed:outline-2 forced-colors:aria-pressed:outline-solid forced-colors:aria-pressed:-outline-offset-2 forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-dashed forced-colors:focus-visible:-outline-offset-2 forced-colors:aria-checked:focus-visible:outline-4 forced-colors:aria-checked:focus-visible:outline-double forced-colors:aria-checked:focus-visible:-outline-offset-4 forced-colors:aria-pressed:focus-visible:outline-4 forced-colors:aria-pressed:focus-visible:outline-double forced-colors:aria-pressed:focus-visible:-outline-offset-4";

/** apps/web's FastBolt: one bolt for Fast, two for Ultrafast. */
// The glyph's box is 14px; bars stop 2px above its bottom, which puts their base on the baseline.
const GLYPH_HEIGHT = 14;
const GLYPH_BASELINE_INSET = 2;

/** apps/web's EffortGlyph: rising bars on whole pixels, the current level and below filled. */
const EffortGlyph = (h: H, count: number, filled: number) => {
  const width = 4 * count - 2;
  const maxBar = GLYPH_HEIGHT - GLYPH_BASELINE_INSET;
  return h
    .el("svg")
    .attrs({
      "aria-hidden": "true",
      width: String(width),
      height: String(GLYPH_HEIGHT),
      viewBox: `0 0 ${width} ${GLYPH_HEIGHT}`,
      style: `width:${width}px;height:${GLYPH_HEIGHT}px`,
      class: "shrink-0 text-current",
      "data-composer-effort-glyph": "",
      "data-composer-control-icon": "",
    })
    .children(
      effortBarHeights(count, maxBar).map((barHeight, index) =>
        h
          .el("rect")
          .key(String(index))
          .attrs({
            x: String(index * 4),
            y: String(maxBar - barHeight),
            width: "2",
            height: String(barHeight),
            fill: "currentColor",
            opacity: index < filled ? "1" : "0.4",
          }),
      ),
    );
};

const FastBolt = (h: H, ultra: boolean) =>
  ultra
    ? h.span
        .attr("aria-hidden", "true")
        .class("relative h-3 w-3.75 shrink-0")
        .children(
          LucideIcon(h, Zap, { size: 12 }).attr("class", "absolute top-0 left-0.75 size-3"),
          LucideIcon(h, Zap, { size: 12, strokeWidth: 4 }).attr(
            "class",
            "absolute top-0 left-0 size-3 fill-current stroke-(--chat-composer-glass-surface) [paint-order:stroke]",
          ),
        )
    : LucideIcon(h, Zap, { size: 12 }).attr("class", "size-3 shrink-0 fill-current");

/** The picker footer's speed segments: a service tier select, or Claude's Fast toggle. */
const SpeedControl = (h: H, m: Messages, descriptors: ReadonlyArray<ProviderOptionDescriptor>) => {
  const { speedSelect, fastToggle } = splitDescriptors(descriptors);
  if (speedSelect) {
    const current =
      speedSelect.currentValue ?? speedSelect.options.find((option) => option.isDefault)?.id;
    return h.div
      .attr("role", "radiogroup")
      .attr("aria-label", speedSelect.label)
      .class("flex rounded-lg bg-input/40 p-0.5")
      .children(
        selectableProviderOptionChoices(speedSelect).map((option) => {
          const speed = serviceTierSpeed(option);
          return h.button
            .key(option.id)
            .attr("type", "button")
            .attr("role", "radio")
            .attr("aria-checked", option.id === current ? "true" : "false")
            .class(FOOTER_SEGMENT)
            .on(
              "click",
              ComposerMessage.SelectedModelOption({ id: speedSelect.id, value: option.id }),
            )
            .children(speed !== null && FastBolt(h, speed === "ultrafast"), option.label);
        }),
      );
  }
  if (!fastToggle) return null;
  return h.div
    .attr("role", "radiogroup")
    .attr("aria-label", fastToggle.label)
    .class("flex rounded-lg bg-input/40 p-0.5")
    .children(
      ([false, true] as const).map((value) =>
        h.button
          .key(String(value))
          .attr("type", "button")
          .attr("role", "radio")
          .attr("aria-checked", (fastToggle.currentValue === true) === value ? "true" : "false")
          .class(FOOTER_SEGMENT)
          .on("click", ComposerMessage.SelectedModelOption({ id: fastToggle.id, value }))
          .children(
            value && FastBolt(h, false),
            value
              ? m(msg({ context: "response speed" })`Fast`)
              : m(msg({ context: "response speed" })`Standard`),
          ),
      ),
    );
};

const UltracodeControl = (h: H, descriptors: ReadonlyArray<ProviderOptionDescriptor>) => {
  const { ultracodeToggle } = splitDescriptors(descriptors);
  if (!ultracodeToggle) return null;
  const on = ultracodeToggle.currentValue === true;
  return h.div.class("flex rounded-lg bg-input/40 p-0.5").children(
    h.button
      .attr("type", "button")
      .attr("aria-pressed", on ? "true" : "false")
      .class(FOOTER_SEGMENT)
      .on("click", ComposerMessage.SelectedModelOption({ id: ultracodeToggle.id, value: !on }))
      .children(
        LucideIcon(h, Workflow, { size: 12 }).attr("class", "size-3 shrink-0"),
        ultracodeToggle.label,
      ),
  );
};

interface ModelPickerOptions {
  readonly m: Messages;
  readonly open: boolean;
  readonly query: string;
  readonly current: string;
  /** The model's full name, which screen readers hear. */
  readonly currentLabel: string;
  /** The trigger's short name, such as "Opus 5.5". */
  readonly triggerLabel: string;
  readonly currentDriver: string;
  readonly effort: ReturnType<typeof describeEffort>;
  readonly modelOptions: ReadonlyArray<ProviderModelOption>;
  /** The selected model's key when its provider no longer lists it (apps/web "Unavailable"). */
  readonly unavailableModel?: string | null;
  readonly providers: ReadonlyArray<ComposerCatalogProvider>;
  readonly pickerProvider: PickerTab;
  readonly favorites: ReadonlyArray<ModelFavorite>;
  readonly highlight: number;
  readonly descriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly runtimeMode: RuntimeModeValue | null;
  readonly runtimeModes: ReadonlyArray<RuntimeModeValue>;
  readonly runtimeModeReasons?: RuntimeModeReasons | undefined;
  readonly permissionsOpen: boolean;
  /** Providers whose older models show. */
  readonly expandedLegacy: ReadonlyArray<ProviderInstanceId>;
  /** Sub-provider sections whose models show. */
  readonly expandedSubProviders: ReadonlyArray<string>;
  /** With several models picked, each launches its own thread (new threads only). */
  readonly multiSelect: boolean;
  readonly selectedModels: ReadonlyArray<string>;
  /** The keymap that names the rows' jump keys. */
  readonly keybindings: ResolvedKeybindingsConfig;
  /** The provider is still listing this workspace's own models. */
  readonly scanning: boolean;
  /**
   * apps/web's lockedProvider: the started thread's provider instance, when it can't switch
   * providers. Other drivers' models are left out and their rail tiles disabled; another
   * instance of the same driver shows its models disabled.
   */
  readonly lockedInstance: ProviderInstanceId | null;
  /** The lock lifts once the thread's worktree is set up, which the disabled rows say. */
  readonly awaitsWorktree?: boolean;
  /** apps/web's resting phone composer draws the trigger at `xs`, its popup opening from the start. */
  readonly resting?: boolean;
}

/** The trigger's label for several picked models: two names, then a count. */
const multipleLabel = (
  m: Messages,
  options: ReadonlyArray<ProviderModelOption>,
  keys: ReadonlyArray<string>,
) => {
  const names = keys.map(
    (key) =>
      options.find((option) => modelKey(option.provider, option.model) === key)?.modelLabel ?? key,
  );
  return names.length > 2
    ? m(
        msg`${plural({ count: names.length - 2 }, { one: gtPart`${{ models: names.slice(0, 2).join(", ") }}, ${{ count: names.length - 2 }} more`, other: gtPart`${{ models: names.slice(0, 2).join(", ") }}, ${{ count: names.length - 2 }} more` })}`,
      )
    : names.join(", ");
};

/**
 * apps/web's ProviderModelPicker: a mouse press on the closed picker's trigger opens it at once,
 * before release. The pointer is captured, so a release over the popup picks no model, and the
 * trigger takes no focus, so the search field takes it. Keyboard and virtual clicks still open
 * it on click.
 */
export const OpenModelPickerOnPress = Mount.makeStream(
  "OpenModelPickerOnPress",
  { args: {} },
  (node: HTMLButtonElement) =>
    Stream.callback<void>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const onPointerDown = (event: PointerEvent) => {
            if (
              node.disabled ||
              node.hasAttribute("data-popup-open") ||
              event.pointerType !== "mouse" ||
              event.button !== 0 ||
              // Virtual clicks can send a mouse pointerdown without a physical press.
              event.buttons !== 1 ||
              event.pressure <= 0 ||
              event.ctrlKey
            ) {
              return;
            }
            node.setPointerCapture(event.pointerId);
            event.preventDefault();
            Queue.offerUnsafe(queue, undefined);
          };
          node.addEventListener("pointerdown", onPointerDown);
          return () => node.removeEventListener("pointerdown", onPointerDown);
        }),
        (release) => Effect.sync(release),
      ).pipe(Effect.andThen(Effect.never)),
    ),
);

export const ModelPicker = (h: H, options: ModelPickerOptions) => {
  const multiple = options.selectedModels.length > 1;
  const providerOf = (instanceId: string) =>
    options.providers.find((provider) => provider.instanceId === instanceId);
  return Popover.Root(h, {
    key: "model",
    props: {
      open: options.open,
      side: "top",
      align: options.resting === true ? "start" : "end",
      sideOffset: 4,
    },
    onEmit: (event) =>
      event._tag === "RequestedOpen"
        ? ComposerMessage.RequestedOpenPanel({ panel: "model" })
        : event._tag === "RequestedClose"
          ? event.reason === "trigger-press"
            ? ComposerMessage.ClickedOpenModelTrigger()
            : ComposerMessage.DismissedPanels()
          : undefined,
    view: (popover) =>
      h.div.class("contents").children(
        popover
          .trigger({ element: h.button.attr("type", "button") })
          .onMount(
            OpenModelPickerOnPress({}).pipe(Mount.map(() => ComposerMessage.PressedModelTrigger())),
          )
          .attr(
            "aria-label",
            multiple
              ? multipleLabel(options.m, options.modelOptions, options.selectedModels)
              : [options.currentLabel, options.effort?.detail].filter(Boolean).join(", "),
          )
          .attr("data-chat-provider-model-picker", "true")
          .class(
            options.resting === true ? COMPOSER_CONTROL_XS : COMPOSER_CONTROL,
            "group/model-trigger min-w-13 shrink justify-between whitespace-nowrap",
          )
          .children(
            h.span
              .class(
                "flex min-w-0 flex-1 items-center",
                options.resting === true ? "gap-1" : "gap-1.5",
              )
              .children(
                multiple
                  ? h.span
                      .attr("data-chat-provider-model-picker-icon", "true")
                      .attr("aria-hidden", "true")
                      .class("flex shrink-0 items-center -space-x-1")
                      .children(
                        options.selectedModels.slice(0, 3).map((key) => {
                          const option = options.modelOptions.find(
                            (entry) => modelKey(entry.provider, entry.model) === key,
                          );
                          const provider = option ? providerOf(option.provider) : undefined;
                          return h.span
                            .key(key)
                            .class(
                              "rounded-full bg-(--chat-composer-glass-surface,var(--background)) ring-2 ring-(--chat-composer-glass-surface,var(--background))",
                            )
                            .children(
                              ProviderIcon(h, {
                                driver: provider?.driver ?? option?.provider ?? "",
                                displayName: option?.providerLabel ?? "",
                                size: 16,
                              }),
                            );
                        }),
                        options.selectedModels.length > 3 &&
                          h.span
                            .class(
                              "relative z-30 flex size-4 items-center justify-center rounded-full bg-(--chat-composer-glass-surface,var(--background)) text-3xs ring-2 ring-(--chat-composer-glass-surface,var(--background))",
                            )
                            .children(`+${options.selectedModels.length - 3}`),
                      )
                  : ProviderIcon(h, {
                      driver: options.currentDriver,
                      displayName: options.currentLabel,
                      size: 16,
                    }),
                h.span
                  .attr("data-chat-provider-model-picker-label", "true")
                  .class("min-w-0 max-w-56 flex-1 overflow-hidden truncate")
                  .children(
                    multiple
                      ? multipleLabel(options.m, options.modelOptions, options.selectedModels)
                      : options.triggerLabel,
                  ),
                !multiple &&
                  options.effort !== null &&
                  (options.effort.word !== null ||
                    options.effort.glyph !== null ||
                    options.effort.speed !== null ||
                    options.effort.ultracode ||
                    options.effort.contextWindow !== null) &&
                  h.span
                    .class(
                      "-ms-0.5 flex shrink-0 items-center gap-1.5 font-normal text-muted-foreground group-hover/model-trigger:text-foreground group-data-popup-open/model-trigger:text-foreground",
                    )
                    .children(
                      options.effort.word !== null
                        ? h.span.class("max-w-24 truncate").children(options.effort.word)
                        : options.effort.glyph !== null &&
                            EffortGlyph(h, options.effort.glyph.count, options.effort.glyph.filled),
                      options.effort.speed !== null &&
                        FastBolt(h, options.effort.speed === "Ultrafast"),
                      options.effort.ultracode &&
                        LucideIcon(h, Workflow, { size: 12 }).attr("class", "size-3 shrink-0"),
                      options.effort.contextWindow !== null &&
                        h.span
                          .attr("data-composer-control-label", "")
                          .attr("data-composer-secondary-trait", "")
                          .class("max-w-24 truncate text-xs")
                          .children(options.effort.contextWindow),
                    ),
              ),
          ),
        // The closed picker is skipped entirely, so a keystroke never ranks or draws the model list.
        popover.portal(h.div) !== undefined && ModelPickerContent(h, popover, options),
      ),
  });
};

const worktreeWaitLabel = (m: Messages, provider: string) =>
  m(msg`${{ provider }} is available once the thread's worktree is set up.`);

const ModelPickerContent = (h: H, popover: Popover.PopoverParts, options: ModelPickerOptions) => {
  // apps/web's getModelDisabledReason for a started thread that can't switch providers.
  const disabledReason = (row: ProviderModelOption) =>
    !lockedOut(row, options.lockedInstance)
      ? null
      : options.awaitsWorktree === true
        ? worktreeWaitLabel(
            options.m,
            options.providers.find((provider) => provider.instanceId === row.provider)
              ?.displayName ?? row.provider,
          )
        : options.m(
            msg`${{ reason: options.m(msg("This thread does not support switching providers after it has started.")) }} Start a new thread to use this model.`,
          );
  const { rows, ungrouped, sections, legacy, legacyExpanded, searching, favoriteKeys } =
    visibleModelRows(options.modelOptions, {
      query: options.query,
      provider: options.pickerProvider,
      favorites: options.favorites,
      expandedLegacy: options.expandedLegacy,
      current: options.current,
      providers: options.providers,
      expandedSubProviders: options.expandedSubProviders,
    });
  const legacyProvider = options.pickerProvider === "favorites" ? null : options.pickerProvider;
  const lockedDriver =
    options.lockedInstance === null
      ? null
      : (options.providers.find((provider) => provider.instanceId === options.lockedInstance)
          ?.driver ?? options.lockedInstance);
  const matchesLock = (provider: ComposerCatalogProvider) =>
    lockedDriver === null || provider.driver === lockedDriver;
  const unavailableProvider =
    options.providers.find((provider) =>
      options.unavailableModel?.startsWith(`${provider.instanceId}::`),
    )?.instanceId ?? null;
  const selectedProvider =
    options.pickerProvider === "favorites"
      ? undefined
      : options.providers.find((provider) => provider.instanceId === options.pickerProvider);
  // apps/web's providerSetupEntries: the open tab's provider, or with Favorites empty, every one.
  const setupProviders = searching
    ? []
    : options.providers.filter(
        (provider) =>
          matchesLock(provider) &&
          provider.offersSetup &&
          (selectedProvider
            ? provider.instanceId === selectedProvider.instanceId
            : rows.length === 0),
      );
  // apps/web's updateRequiredNotices: the open tab's provider, or every one a search spans.
  const locale = currentLocale();
  const updateNotices = options.providers.flatMap((provider) => {
    const shown = searching
      ? matchesLock(provider)
      : provider.instanceId === selectedProvider?.instanceId;
    if (!shown || !isProviderDriverKind(provider.driver)) return [];
    const source = {
      driver: provider.driver,
      ...(provider.updateRequiredModels === undefined
        ? {}
        : { updateRequiredModels: provider.updateRequiredModels }),
      ...(provider.versionAdvisory === undefined
        ? {}
        : { versionAdvisory: provider.versionAdvisory }),
    };
    const notice = formatProviderUpdateRequiredNotice(source, options.query, options.m, locale);
    return notice === null
      ? []
      : [
          {
            instanceId: provider.instanceId,
            notice,
            canUpdateInSettings: !providerUpdateChannelLags(source, options.query),
          },
        ];
  });
  const highlighted =
    rows.length === 0 || options.highlight < 0 ? -1 : Math.min(options.highlight, rows.length - 1);
  // apps/web: Enter picks only a highlighted row.
  const highlightedRow = highlighted < 0 ? undefined : rows[highlighted];
  const enterRow =
    highlightedRow === undefined || lockedOut(highlightedRow, options.lockedInstance)
      ? undefined
      : highlightedRow;
  const providerOf = (instanceId: string) =>
    options.providers.find((provider) => provider.instanceId === instanceId);
  const selectedKeys = new Set(
    options.selectedModels.length > 0 ? options.selectedModels : [options.current],
  );
  // apps/web numbers only the rows that can be picked.
  const pickable = rows.filter((row) => !lockedOut(row, options.lockedInstance));
  const jumpLabelByKey = new Map(
    MODEL_PICKER_JUMP_KEYBINDING_COMMANDS.flatMap((command, index) => {
      const row = pickable[index];
      return row === undefined
        ? []
        : [
            [
              modelKey(row.provider, row.model),
              shortcutLabelForCommand(command, {
                keybindings: options.keybindings,
                context: { terminalFocus: false, modelPickerOpen: true },
              }),
            ] as const,
          ];
    }),
  );
  // In Favorites every row is starred, so the star shows only on hover.
  const starOnHover = options.pickerProvider === "favorites" && !searching;
  const pick = (row: ProviderModelOption, additive: boolean) =>
    additive && options.multiSelect
      ? ComposerMessage.ToggledModelSelection({ provider: row.provider, model: row.model })
      : ComposerMessage.PickedModel({ provider: row.provider, model: row.model });
  // apps/web's sub-provider heading: its name, then its model count or why it can't be used.
  const sectionHeading = (section: (typeof sections)[number]) => {
    const unavailable = section.unavailableReason !== null;
    return h.button
      .key(section.key)
      .attr("type", "button")
      .attr("disabled", unavailable ? "" : undefined)
      .attr("aria-expanded", unavailable ? undefined : section.expanded ? "true" : "false")
      .class(
        "group mb-0.5 flex min-h-7 w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-left text-sm outline-none hover:bg-foreground/[0.09] focus-visible:bg-foreground/[0.09] disabled:cursor-not-allowed disabled:opacity-64 disabled:hover:bg-transparent",
      )
      .on("click", ComposerMessage.ToggledSubProviderSection({ key: section.key }))
      .children(
        h.div.class("min-w-0 flex-1 text-left").children(
          h.div
            .class("flex min-w-0 items-center gap-2")
            .children(
              h.div
                .class("min-w-0 truncate text-sm font-normal leading-snug")
                .children(section.name),
              unavailable &&
                Badge(h, { variant: "outline", size: "sm" }).children(
                  options.m(msg({ context: "backend cannot be used right now" })`Unavailable`),
                ),
            ),
          h.div.class("mt-1 text-xs font-normal leading-snug text-muted-foreground").children(
            section.unavailableReason ??
              options.m(
                msg`${plural(
                  { count: section.models.length },
                  {
                    one: gtPart`${{ count: section.models.length }} model`,
                    other: gtPart`${{ count: section.models.length }} models`,
                  },
                )}`,
              ),
          ),
        ),
        !unavailable &&
          LucideIcon(h, ChevronRight, { size: 16 }).attr(
            "class",
            section.expanded
              ? "size-4 shrink-0 rotate-90 transition-transform"
              : "size-4 shrink-0 transition-transform",
          ),
      );
  };
  // Rows run ungrouped, then each expanded section's; every section's heading leads its rows.
  const withSectionHeadings = <A>(elements: ReadonlyArray<A>) => {
    let offset = ungrouped.length;
    return sections.length === 0
      ? elements
      : [
          ...elements.slice(0, offset),
          ...sections.flatMap((section) => {
            const start = offset;
            offset += section.expanded ? section.models.length : 0;
            return [sectionHeading(section), ...elements.slice(start, offset)];
          }),
        ];
  };
  return Popover.Content(h, popover, {
    padding: "none",
    popupClass: "max-w-[calc(100vw-2rem)]",
    popupAttributes: { "aria-label": options.m(msg("Choose model")) },
    children: [
      h.div.class("flex max-h-(--available-height) flex-col").children(
        h.div.class("flex h-86.5 min-h-0").children(
          h.div
            .attr("data-model-picker-content", "true")
            .class("relative flex w-screen max-w-90 flex-row overflow-hidden")
            .children(
              ProviderRail(h, {
                m: options.m,
                providers: options.providers,
                selected: searching ? null : options.pickerProvider,
                lockedDriver,
                awaitsWorktree: options.awaitsWorktree === true,
                unavailableProvider,
              }),
              h.div
                .class(
                  "flex min-h-0 flex-1 flex-col overflow-hidden border-l border-border/70 bg-muted/40",
                )
                .children(
                  h.label.class("block min-w-0 shrink-0 cursor-text px-3 pt-2.5").children(
                    h.div
                      .class(
                        "relative -translate-y-px border-b border-border/70 pb-1.5 transition-colors focus-within:border-ring",
                      )
                      .children(
                        LucideIcon(h, Search, { size: 16 }).attr(
                          "class",
                          "pointer-events-none absolute top-1.5 left-0 size-4 shrink-0 text-muted-foreground/55",
                        ),
                        Input(h, {
                          value: options.query,
                          size: "sm",
                          appearance: "bare",
                          onUpdate: (query) => ComposerMessage.UpdatedModelQuery({ query }),
                        })
                          .attr("type", "text")
                          .attr("role", "combobox")
                          .attr("aria-expanded", "true")
                          .attr("placeholder", options.m(msg("Search models...")))
                          .attr("aria-label", options.m(msg("Search models")))
                          .attr("autofocus", "")
                          .on(
                            "keydown",
                            ({ key, shift, alt, ctrl, meta, composing, repeat, selectionStart }) =>
                              // apps/web: an input method's, a held or a modified Enter or Escape
                              // neither picks nor closes; Shift+Enter still toggles.
                              (key === "Enter" || key === "Escape") &&
                              (composing ||
                                repeat ||
                                alt ||
                                ctrl ||
                                meta ||
                                (key === "Escape" && shift))
                                ? undefined
                                : // apps/web: Right at the search's end goes to the effort column,
                                  // picking the highlighted model first, as the column shows its levels.
                                  key === "ArrowRight" &&
                                    !shift &&
                                    !alt &&
                                    !ctrl &&
                                    !meta &&
                                    selectionStart === options.query.length
                                  ? ComposerMessage.PressedModelSearchEffortKey(
                                      enterRow !== undefined &&
                                        modelKey(enterRow.provider, enterRow.model) !==
                                          options.current
                                        ? { provider: enterRow.provider, model: enterRow.model }
                                        : {},
                                    )
                                  : // apps/web: Left in an empty search, or Shift+Tab, goes to the rail.
                                    !searching &&
                                      !alt &&
                                      !ctrl &&
                                      !meta &&
                                      ((key === "ArrowLeft" &&
                                        !shift &&
                                        options.query.length === 0) ||
                                        (key === "Tab" && shift))
                                    ? ComposerMessage.PressedModelSearchRailKey()
                                    : key === "ArrowDown" || key === "ArrowUp"
                                      ? ComposerMessage.MovedModelHighlight({
                                          delta: key === "ArrowDown" ? 1 : -1,
                                        })
                                      : key === "Enter" && enterRow
                                        ? pick(enterRow, shift)
                                        : key === "Escape"
                                          ? ComposerMessage.PressedModelSearchEscape()
                                          : undefined,
                            { preventDefault: true },
                          ),
                      ),
                  ),
                  h.div
                    .attr("role", "listbox")
                    .attr("aria-label", options.m(msg("Models")))
                    .attr("aria-multiselectable", options.multiSelect ? "true" : undefined)
                    .class(
                      "scrollbar-gutter-stable min-h-0 flex-1 overflow-y-auto overscroll-y-contain py-1.5 pr-px pl-3",
                    )
                    .children(
                      rows.length === 0 && sections.length === 0 && legacy.length === 0
                        ? setupProviders.length === 0 &&
                            h.div
                              .class("px-2 py-1.5 text-sm text-muted-foreground")
                              .children(
                                options.pickerProvider === "favorites" && !searching
                                  ? options.m(msg("No favorites yet"))
                                  : options.scanning
                                    ? options.m(msg("Searching project models..."))
                                    : options.m(msg("No models found")),
                              )
                        : [
                            ...withSectionHeadings(
                              rows.map((row, index) => {
                                const key = modelKey(row.provider, row.model);
                                const selected = selectedKeys.has(key);
                                const favorite = favoriteKeys.has(key);
                                const provider = providerOf(row.provider);
                                const catalogModel = provider?.models.find(
                                  (entry) => entry.slug === row.model,
                                );
                                const jumpLabel = jumpLabelByKey.get(key) ?? null;
                                const disabled = disabledReason(row);
                                // apps/web: a sub-provider gets its own line, unless a heading
                                // above the row already names it.
                                const subProvider = catalogModel?.subProvider;
                                const showSubProvider =
                                  subProvider !== undefined &&
                                  (sections.length === 0 || index < ungrouped.length);
                                const element = h.div
                                  .key(key)
                                  .attr("role", "option")
                                  .attr("aria-selected", selected ? "true" : "false")
                                  .attr(
                                    "aria-label",
                                    [row.modelLabel, row.providerLabel, subProvider]
                                      .filter(Boolean)
                                      .join(", "),
                                  )
                                  .attr("aria-disabled", disabled === null ? undefined : "true")
                                  .attr("data-highlighted", index === highlighted ? "" : undefined)
                                  .class(
                                    "group relative mb-0.5 flex min-h-7 w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-sm outline-none hover:bg-foreground/[0.09] data-highlighted:bg-foreground/[0.09] aria-disabled:cursor-not-allowed aria-disabled:opacity-64",
                                    PICKER_HIGHLIGHTED_FORCED_COLORS,
                                  )
                                  .on("pointerenter", ComposerMessage.HoveredModelRow({ index }))
                                  .on("click", ({ shift }) =>
                                    disabled === null ? pick(row, shift) : undefined,
                                  )
                                  .children(
                                    ProviderIcon(h, {
                                      driver: provider?.driver ?? row.provider,
                                      displayName: row.providerLabel,
                                      size: 16,
                                    }),
                                    h.div.class("min-w-0 flex-1 text-left").children(
                                      h.div.class("flex min-w-0 items-center gap-2").children(
                                        h.div
                                          .class(
                                            "line-clamp-2 min-w-0 text-sm font-normal leading-snug wrap-break-word",
                                          )
                                          .children(row.modelLabel),
                                        selected &&
                                          LucideIcon(h, Check, { size: 14 }).attr(
                                            "class",
                                            "pointer-events-none size-3.5 shrink-0 text-muted-foreground",
                                          ),
                                        catalogModel?.badge === "new" &&
                                          h.span
                                            .attr("aria-label", options.m(msg("New model")))
                                            .class(
                                              "shrink-0 rounded border border-update/35 bg-update/15 px-0.5 py-px text-3xs font-bold uppercase leading-none tracking-wide text-update-foreground",
                                            )
                                            .children(
                                              options.m(
                                                msg({
                                                  context: "badge on a newly added model",
                                                })`New`,
                                              ),
                                            ),
                                        (catalogModel?.isUnavailable === true ||
                                          key === options.unavailableModel) &&
                                          Badge(h, { variant: "outline", size: "sm" }).children(
                                            options.m(
                                              msg({
                                                context: "badge on a model that cannot be selected",
                                              })`Unavailable`,
                                            ),
                                          ),
                                      ),
                                      showSubProvider &&
                                        h.div
                                          .attr("dir", "auto")
                                          .class(
                                            "truncate text-xs leading-snug text-muted-foreground/70",
                                          )
                                          .children(subProvider),
                                      catalogModel?.notice &&
                                        h.div
                                          .attr("dir", textDirection(catalogModel.notice))
                                          .class(
                                            "mt-1 text-xs font-normal leading-snug text-muted-foreground wrap-break-word",
                                          )
                                          .children(catalogModel.notice),
                                    ),
                                    h.button
                                      .attr("type", "button")
                                      .attr(
                                        "aria-label",
                                        favorite
                                          ? options.m(msg("Remove from favorites"))
                                          : options.m(msg("Add to favorites")),
                                      )
                                      .attr("aria-pressed", favorite ? "true" : "false")
                                      .class(
                                        "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-(--control-radius) text-muted-foreground hover:bg-accent hover:text-foreground",
                                      )
                                      .on(
                                        "click",
                                        ComposerMessage.ToggledFavorite({
                                          provider: row.provider,
                                          model: row.model,
                                        }),
                                      )
                                      .children(
                                        LucideIcon(h, Star, { size: 12 }).attr(
                                          "class",
                                          [
                                            "pointer-events-none size-3",
                                            favorite && "fill-current text-warning",
                                            (!favorite || starOnHover) &&
                                              "opacity-0 group-hover:opacity-100 group-data-highlighted:opacity-100 in-focus-visible:opacity-100 pointer-coarse:opacity-100",
                                          ]
                                            .filter(Boolean)
                                            .join(" "),
                                        ),
                                      ),
                                    jumpLabel !== null && Kbd(h).children(jumpLabel),
                                    // apps/web: a row that can't be picked says why on hover. The
                                    // tooltip needs a button, which covers the row.
                                    disabled !== null &&
                                      Tooltip.Trigger(h, {
                                        key: `disabled-${key}`,
                                        label: disabled,
                                        side: "left",
                                        render: (trigger) =>
                                          trigger(
                                            h.button
                                              .attr("type", "button")
                                              .attr("tabindex", "-1")
                                              .attr("aria-label", disabled)
                                              .class(
                                                "absolute inset-0 cursor-not-allowed rounded-sm",
                                              ),
                                          ),
                                      }),
                                  );
                                return element;
                              }),
                            ),
                            legacy.length > 0 &&
                              legacyProvider !== null &&
                              h.button
                                .key("legacy")
                                .attr("type", "button")
                                .attr("aria-expanded", legacyExpanded ? "true" : "false")
                                .class(
                                  "group mb-0.5 flex min-h-7 w-full cursor-pointer items-center rounded-sm px-2 py-1 text-left text-sm text-muted-foreground outline-none hover:bg-foreground/[0.09] hover:text-foreground focus-visible:bg-foreground/[0.09]",
                                )
                                .on(
                                  "click",
                                  ComposerMessage.ToggledLegacyModels({
                                    provider: legacyProvider,
                                  }),
                                )
                                .children(
                                  legacyExpanded
                                    ? options.m(
                                        msg({
                                          context: "collapses the list of older models",
                                        })`Show less`,
                                      )
                                    : options.m(
                                        msg({
                                          context: "expands the list of older models",
                                        })`Show more`,
                                      ),
                                ),
                          ],
                    ),
                  setupProviders.length > 0 &&
                    h.div
                      .class("max-h-44 shrink-0 overflow-y-auto border-t border-border/70 p-2")
                      .children(
                        setupProviders.map((provider) =>
                          h.div
                            .key(provider.instanceId)
                            .class("px-1 py-1.5 text-xs leading-snug")
                            .children(
                              h.p
                                .class("line-clamp-3 text-muted-foreground")
                                .children(options.m(provider.statusMessage)),
                              InlineButton(h, {
                                onPress: ComposerMessage.PressedOpenProviderSetup({
                                  instanceId: provider.instanceId,
                                }),
                              })
                                .class("mt-1")
                                .children(
                                  setupProviders.length > 1
                                    ? options.m(msg`Set up ${{ provider: provider.displayName }}`)
                                    : options.m(msg("Open provider setup")),
                                ),
                            ),
                        ),
                      ),
                  updateNotices.map(({ instanceId, notice, canUpdateInSettings }) =>
                    h.p
                      .key(`update:${instanceId}`)
                      .class(
                        "shrink-0 border-t border-border/70 px-3 py-2 text-xs leading-snug text-muted-foreground",
                      )
                      .children(
                        notice,
                        canUpdateInSettings && " ",
                        canUpdateInSettings &&
                          InlineButton(h, {
                            onPress: ComposerMessage.PressedOpenProviderSetup({}),
                          }).children(options.m(msg("Provider settings"))),
                      ),
                  ),
                ),
            ),
          EffortColumn(h, {
            m: options.m,
            descriptors: options.descriptors,
            modelLabel: options.unavailableModel ? null : options.triggerLabel,
          }),
        ),
        h.div
          .class(
            "flex flex-wrap items-center gap-2 border-t border-border/70 bg-muted/40 px-3 py-2",
          )
          .children(
            SpeedControl(h, options.m, options.descriptors),
            UltracodeControl(h, options.descriptors),
            options.runtimeMode !== null &&
              PickerPermissionsMenu(h, {
                m: options.m,
                open: options.permissionsOpen,
                mode: options.runtimeMode,
                modes: options.runtimeModes,
                reasons: options.runtimeModeReasons,
              }),
          ),
      ),
    ],
  });
};

/** A mode of the Permissions row, which takes focus when its menu opens on it. */
export const PermissionModeRef = Html.ref("ComposerPermissionMode", "div");

/** apps/web's picker-footer PermissionsMenu: names the mode and nests the choice one menu deeper. */
const PickerPermissionsMenu = (
  h: H,
  options: {
    readonly m: Messages;
    readonly open: boolean;
    readonly mode: RuntimeModeValue;
    readonly modes: ReadonlyArray<RuntimeModeValue>;
    readonly reasons?: RuntimeModeReasons | undefined;
  },
) =>
  Menu.Root(h, {
    key: "picker-permissions",
    props: {
      open: options.open,
      side: "top",
      align: "end",
      modal: false,
      items: permissionItems(options.m, options.modes, options.mode, options.reasons),
    },
    onEmit: Menu.events(h, {
      onOpen: () => ComposerMessage.ToggledPickerPermissions({ open: true }),
      onClose: (reason) =>
        reason === "escape-key" || reason === "item-press"
          ? ComposerMessage.ClosedComposerMenu({ refocus: true })
          : ComposerMessage.ToggledPickerPermissions({ open: false }),
      onPick: pickRuntimeMode,
    }),
    view: (menu) =>
      h.div.class("contents").children(
        menu
          .trigger({ element: h.button.attr("type", "button") })
          .attr("data-composer-permissions-trigger", "true")
          .attr(
            "aria-label",
            options.m(
              msg`Permissions: ${{ mode: options.m(RUNTIME_MODE_CONFIG[options.mode].label) }}`,
            ),
          )
          .class(
            "ms-auto flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground outline-none hover:bg-foreground/[0.09] hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-foreground/[0.09] data-popup-open:text-foreground",
          )
          .children(
            RuntimeModeIcon(h, options.mode, 14),
            options.m(RUNTIME_MODE_CONFIG[options.mode].label),
            LucideIcon(h, ChevronUp, { size: 12 }),
          ),
        Menu.Popup(h, menu).children(PermissionsSection(h, menu, options)),
      ),
  });

/**
 * apps/web's ComposerStashMenu placement: the stash opens over the prompt, where the command menu
 * does, from the badge in the banner dock.
 */
const STASH_SNIPPET_MAX_CHARS = 90;

/**
 * apps/web's stashEntrySnippet: one line of plain text, where references read as their labels and
 * only a model the composer draws as a chip reads as its slug.
 */
export function stashSnippet(
  text: string,
  models: ReadonlySet<string>,
): { readonly text: string; readonly direction: TextDirection | undefined } | null {
  const lines = assistantCitationsToPlainText(
    composerModelMentionsToPlainText(
      composerFileLinksToPlainText(
        replaceComposerContextReferences(text, (reference) => reference.label),
      ),
      (source, { model }) => (models.has(source) ? model : undefined),
    ),
  )
    .trim()
    .replace(/\s+/g, (space) => (/[\r\n]/.test(space) ? "\n" : " "));
  if (lines.length === 0) return null;
  const flat = lines.replaceAll("\n", " ");
  if (flat.length <= STASH_SNIPPET_MAX_CHARS) {
    return { text: flat, direction: markdownProseDirection(lines, { flatten: true }) };
  }
  const end = graphemePrefix(flat, STASH_SNIPPET_MAX_CHARS).length;
  return {
    text: `${flat.slice(0, end).trimEnd()}…`,
    direction: markdownProseDirection(lines.slice(0, end), { flatten: true }),
  };
}

/** A stash entry's restore button, which a moved highlight keeps in view. */
export const StashEntryRef = Html.ref("ComposerStashEntry", "button");

export const StashDrawer = (
  h: H,
  options: {
    readonly m: Messages;
    readonly entries: ReadonlyArray<StashEntry>;
    readonly mod: string;
    /** apps/web's highlighted entry, which Enter restores and Mod+Backspace deletes. */
    readonly highlighted: string | null;
    /** The environment's model mention sources, which read as their slugs. */
    readonly models: ReadonlySet<string>;
  },
) =>
  h.div
    .attr("data-slot", "composer-stash-menu")
    .onMount(ReturnStashFocus({}))
    .class(
      "absolute inset-x-[22px] bottom-[calc(100%-1rem-1px)] z-0 flex max-h-72 flex-col overflow-hidden rounded-t-2xl border border-border bg-surface-raised/65 pb-[calc(1rem+1px)] shadow-[0_16px_40px_-18px_rgb(0_0_0/55%)] backdrop-blur-xl",
    )
    .children(
      h.div
        .class("px-2 pt-2 pb-1 text-xs font-medium text-muted-foreground")
        .children(options.m(msg({ context: "noun, saved prompts set aside for later" })`Stash`)),
      h.ul
        .attr("aria-label", options.m(msg("Stashed prompts")))
        // A click focuses the list only while it scrolls, and Space then scrolls it, not the draft.
        .attr("aria-keyshortcuts", "Space Shift+Space")
        .class("flex max-h-56 flex-col gap-0.5 overflow-y-auto p-1")
        .children(
          options.entries.length === 0
            ? h.li
                .class("px-2 py-1.5 text-xs text-muted-foreground")
                .children(
                  `${options.m(msg("Nothing stashed yet."))} ${options.m(
                    msg`Press ${{ shortcut: `${options.mod}+S` }} with a prompt in the composer to stash it.`,
                  )}`,
                )
            : options.entries.map((entry) => {
                const stashed = stashSnippet(entry.text, options.models);
                const snippet = stashed?.text ?? options.m(msg("(empty)"));
                const highlighted = entry.id === options.highlighted;
                return h.li
                  .key(entry.id)
                  .attr("data-stash-entry", entry.id)
                  .attr("data-highlighted", highlighted ? "" : undefined)
                  .class(
                    "flex items-center gap-1 rounded-sm",
                    highlighted
                      ? "bg-accent text-accent-foreground forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
                      : "",
                  )
                  .on("pointermove", () =>
                    highlighted ? undefined : ComposerMessage.HighlightedStash({ id: entry.id }),
                  )
                  .on("focusin", () =>
                    highlighted ? undefined : ComposerMessage.HighlightedStash({ id: entry.id }),
                  )
                  .children(
                    Button(h, {
                      variant: "ghost",
                      size: "sm",
                      align: "start",
                      weight: "normal",
                      flex: "grow",
                      onPress: ComposerMessage.RestoredStash({ id: entry.id }),
                    })
                      .attr("aria-label", options.m(msg`Restore stashed prompt: ${{ snippet }}`))
                      .ref(StashEntryRef.at(entry.id))
                      .class("min-w-0")
                      .children(
                        h.span
                          .class("truncate text-start")
                          .attr("dir", stashed?.direction ?? markdownProseDirection(snippet))
                          .children(snippet),
                        entry.attachments.length > 0 &&
                          h.span
                            .class("shrink-0 text-xs text-muted-foreground")
                            .children(
                              options.m(
                                msg`${plural({ count: entry.attachments.length }, { one: gtPart`(${{ count: entry.attachments.length }} attachment)`, other: gtPart`(${{ count: entry.attachments.length }} attachments)` })}`,
                              ),
                            ),
                      ),
                    Button(h, {
                      variant: "ghost-destructive",
                      size: "icon-micro",
                      onPress: ComposerMessage.DeletedStash({ id: entry.id }),
                    })
                      .attr("aria-label", options.m(msg("Delete stashed prompt")))
                      .attr("data-stash-delete", "")
                      .children(Icons.trash(h, 11)),
                  );
              }),
        ),
    );
