import type * as Html from "effect/ui/html/Html";
import { Button as KitButton, type ButtonElement } from "effect/ui/kit";

import { mergeClasses } from "./internal.ts";

// apps/web/src/components/ui/button.tsx's class strings verbatim (copied, not hand-tuned).

export const BUTTON_VARIANTS = [
  "default",
  "destructive",
  "destructive-outline",
  "outline",
  "secondary",
  "ghost",
  "ghost-muted",
  "ghost-destructive",
  "ghost-warning",
  "link",
  "success",
  "glass",
  "media-navigation",
  "media-action",
  "media-ghost",
  "media-close",
  "overlay",
  "picker-row",
  "warning-outline",
] as const;

export type ButtonVariant = (typeof BUTTON_VARIANTS)[number];

export const BUTTON_SIZES = [
  "micro",
  "compact",
  "xs",
  "xs-multiline",
  "sm",
  "sm-touch",
  "sm-multiline",
  "default",
  "multiline",
  "lg",
  "xl",
  "sm-pill",
  "xs-pill",
  "icon-micro",
  "icon-tiny",
  "icon-xs",
  "icon-sm",
  "icon",
  "icon-pill",
  "icon-sm-pill",
  "icon-xs-pill",
  "icon-sm-round",
  "icon-fixed-sm",
  "icon-picker",
] as const;

export type ButtonSize = (typeof BUTTON_SIZES)[number];

const BASE =
  "[--control-icon-color:currentColor] [&_svg]:-mx-0.5 [&_[data-slot=icon]]:-mx-0.5 relative inline-flex shrink-0 cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-[var(--control-radius)] border font-medium text-base outline-none transition-[box-shadow,scale] [&:is(:hover,:active):not([aria-haspopup]):not(:disabled):not([aria-disabled=true])]:will-change-[scale] [&:active:not([aria-haspopup])]:scale-[0.97] before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--control-radius)-1px)] pointer-coarse:after:absolute pointer-coarse:after:size-full pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-64 aria-disabled:cursor-not-allowed aria-disabled:opacity-64 sm:text-sm [&_svg:not([class*='text-'])]:text-[var(--control-icon-color)] [&_svg:not([class*='size-'])]:size-4.5 sm:[&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0";

const VARIANTS: Record<ButtonVariant, string> = {
  default:
    "not-disabled:inset-shadow-[0_1px_--theme(--color-white/16%)] border-primary bg-primary text-primary-foreground shadow-primary/24 shadow-xs [:active,[data-pressed]]:inset-shadow-[0_1px_--theme(--color-black/8%)] [:disabled,:active,[data-pressed]]:shadow-none [:hover,[data-pressed]]:bg-primary/90",
  destructive:
    "not-disabled:inset-shadow-[0_1px_--theme(--color-white/16%)] border-destructive bg-destructive text-white shadow-destructive/24 shadow-xs [:active,[data-pressed]]:inset-shadow-[0_1px_--theme(--color-black/8%)] [:disabled,:active,[data-pressed]]:shadow-none [:hover,[data-pressed]]:bg-destructive/90",
  "destructive-outline":
    "border-input bg-popover not-dark:bg-clip-padding text-destructive-foreground shadow-xs/5 not-disabled:not-active:not-data-pressed:before:shadow-[0_1px_--theme(--color-black/4%)] dark:bg-input/32 dark:not-disabled:before:shadow-[0_-1px_--theme(--color-white/2%)] dark:not-disabled:not-active:not-data-pressed:before:shadow-[0_-1px_--theme(--color-white/6%)] [:disabled,:active,[data-pressed]]:shadow-none [:hover,[data-pressed]]:border-destructive/32 [:hover,[data-pressed]]:bg-destructive/4",
  outline:
    "[--control-icon-color:var(--contrast-muted-foreground)] border-input bg-popover not-dark:bg-clip-padding text-foreground shadow-xs/5 not-disabled:not-active:not-data-pressed:before:shadow-[0_1px_--theme(--color-black/4%)] dark:bg-input/32 dark:not-disabled:before:shadow-[0_-1px_--theme(--color-white/2%)] dark:not-disabled:not-active:not-data-pressed:before:shadow-[0_-1px_--theme(--color-white/6%)] [:disabled,:active,[data-pressed]]:shadow-none [:hover,[data-pressed]]:bg-accent/50 dark:[:hover,[data-pressed]]:bg-input/64",
  secondary:
    "border-transparent bg-secondary text-secondary-foreground [:active,[data-pressed]]:bg-secondary/80 [:hover,[data-pressed]]:bg-secondary/90",
  ghost:
    "[--control-icon-color:var(--contrast-muted-foreground)] border-transparent text-foreground data-pressed:bg-accent [:hover,[data-pressed]]:bg-accent",
  "ghost-muted":
    "[--control-icon-color:currentColor] border-transparent text-muted-foreground data-pressed:bg-accent [:hover,[data-pressed]]:bg-accent [:hover,[data-pressed]]:text-foreground",
  "ghost-destructive":
    "[--control-icon-color:currentColor] border-transparent text-muted-foreground data-pressed:bg-accent [:hover,[data-pressed]]:bg-accent [:hover,[data-pressed]]:text-destructive",
  "ghost-warning":
    "[--control-icon-color:currentColor] border-transparent text-warning-foreground/64 [:hover,[data-pressed]]:bg-warning/24 [:hover,[data-pressed]]:text-warning-foreground",
  link: "border-transparent underline-offset-4 [:hover,[data-pressed]]:underline",
  glass:
    "surface-glass [--control-icon-color:var(--contrast-muted-foreground)] rounded-full border-border/60 text-foreground shadow-sm before:rounded-full [:hover,[data-pressed]]:border-border",
  // White on artwork or video: the sidebar toggle over the stage. apps/web's also places itself
  // (`absolute top-1/2 …`); here the caller lays it out.
  "media-navigation":
    "[--control-icon-color:currentColor] border-transparent text-white/90 data-pressed:bg-accent [:hover,[data-pressed]]:bg-white/10 [:hover,[data-pressed]]:text-white focus-visible:ring-white focus-visible:ring-offset-transparent",
  /** apps/web's borderless action on expanded media: the lightbox's header buttons. */
  "media-action":
    "[--control-icon-color:currentColor] border-transparent text-white/90 [:hover,[data-pressed]]:bg-white/10 [:hover,[data-pressed]]:text-white focus-visible:ring-white focus-visible:ring-offset-transparent",
  /** `ghost` on artwork: white text, a light hover, the default focus ring. */
  "media-ghost":
    "[--control-icon-color:var(--contrast-muted-foreground)] border-transparent text-white/90 data-pressed:bg-accent [:hover,[data-pressed]]:bg-white/10 [:hover,[data-pressed]]:text-white",
  /** apps/web's close button on media, such as an attachment tile's remove. */
  "media-close":
    "[--control-icon-color:currentColor] border-transparent bg-black/65 text-white shadow-sm ring-1 ring-white/20 [:hover,[data-pressed]]:bg-black/80 focus-visible:ring-white",
  /** apps/web's dark control over an image, such as a failed upload's retry. */
  overlay: "border-transparent bg-black/70 text-white/65 [:hover,[data-pressed]]:bg-black/90",
  /** A row of a picker list (issue labels, assignees): `ghost` laid out as a left-aligned list row. */
  "picker-row":
    "[--control-icon-color:var(--contrast-muted-foreground)] border-transparent text-foreground data-pressed:bg-accent [:hover,[data-pressed]]:bg-accent flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-xs outline-none hover:bg-accent focus-visible:bg-accent justify-start",
  "warning-outline":
    "border-warning/32 bg-warning-surface text-warning-foreground shadow-xs/5 [:disabled,:active,[data-pressed]]:shadow-none [:hover,[data-pressed]]:border-warning/40 [:hover,[data-pressed]]:bg-warning/16 dark:[:hover,[data-pressed]]:bg-warning/24",
  success:
    "border-success bg-success text-white shadow-xs shadow-success/24 [:hover,[data-pressed]]:bg-success/90 [:disabled,:active,[data-pressed]]:shadow-none",
};

const SIZES: Record<ButtonSize, string> = {
  micro:
    "h-5 gap-1.5 rounded-sm px-[calc(--spacing(1.5)-1px)] text-[11px] before:rounded-[calc(var(--radius-sm)-1px)] sm:text-[11px] [&_svg:not([class*='size-'])]:size-3 sm:[&_svg:not([class*='size-'])]:size-3",
  compact:
    "h-7 gap-1.5 rounded-md px-[calc(--spacing(2)-1px)] text-xs before:rounded-[calc(var(--radius-md)-1px)] [&_svg:not([class*='size-'])]:size-3.5",
  xs: "h-7 gap-1.5 px-[calc(--spacing(2)-1px)] text-sm sm:h-6 sm:text-xs [&_svg:not([class*='size-'])]:size-4 sm:[&_svg:not([class*='size-'])]:size-3.5",
  "xs-multiline":
    "min-h-7 gap-1.5 px-[calc(--spacing(2)-1px)] py-[calc(--spacing(1)-1px)] text-sm whitespace-normal sm:min-h-6 sm:text-xs [&_svg:not([class*='size-'])]:size-4 sm:[&_svg:not([class*='size-'])]:size-3.5",
  sm: "h-8 gap-1.5 px-[calc(--spacing(2.5)-1px)] sm:h-7",
  "sm-touch": "h-11 gap-1.5 px-[calc(--spacing(2.5)-1px)] sm:h-7",
  "sm-multiline":
    "min-h-8 gap-1.5 px-[calc(--spacing(2.5)-1px)] py-[calc(--spacing(1)-1px)] whitespace-normal sm:min-h-7",
  default: "h-9 px-[calc(--spacing(3)-1px)] sm:h-8",
  multiline:
    "min-h-9 px-[calc(--spacing(3)-1px)] py-[calc(--spacing(1.5)-1px)] whitespace-normal sm:min-h-8",
  lg: "h-10 px-[calc(--spacing(3.5)-1px)] sm:h-9",
  xl: "h-11 px-[calc(--spacing(4)-1px)] text-lg sm:h-10 sm:text-base [&_svg:not([class*='size-'])]:size-5 sm:[&_svg:not([class*='size-'])]:size-4.5",
  "sm-pill": "h-8 gap-1.5 rounded-full px-2.5 sm:h-7",
  "xs-pill":
    "h-6 gap-1 rounded-full px-[calc(--spacing(2)-1px)] text-sm before:rounded-full sm:h-5 sm:text-xs [&_svg:not([class*='size-'])]:size-4 sm:[&_svg:not([class*='size-'])]:size-3.5",
  "icon-micro":
    "size-5 rounded-sm p-0 before:rounded-[calc(var(--radius-sm)-1px)] [&_svg:not([class*='size-'])]:size-3",
  "icon-tiny": "size-4 p-0 [&_svg:not([class*='size-'])]:size-3",
  "icon-xs":
    "size-7 sm:size-6 not-in-data-[slot=input-group]:[&_svg:not([class*='size-'])]:size-4 sm:not-in-data-[slot=input-group]:[&_svg:not([class*='size-'])]:size-3.5",
  "icon-sm": "size-8 sm:size-7",
  icon: "size-9 sm:size-8",
  "icon-pill": "size-9 rounded-full before:rounded-full sm:size-8",
  "icon-sm-pill": "size-8 rounded-full before:rounded-full sm:size-7",
  "icon-xs-pill":
    "size-6 rounded-full before:rounded-full sm:size-5 [&_svg:not([class*='size-'])]:size-4 sm:[&_svg:not([class*='size-'])]:size-3.5",
  "icon-sm-round": "size-8 rounded-full sm:size-7",
  /** 28px at every width. */
  "icon-fixed-sm": "size-7 sm:size-7",
  /** An icon picker's trigger: `default` padding and height, 36px wide. */
  "icon-picker": "size-9 px-[calc(--spacing(3)-1px)] sm:h-8",
};

export interface ButtonStyle {
  readonly variant?: ButtonVariant | undefined;
  readonly size?: ButtonSize | undefined;
  /** Where the content sits; centered by default. `start` and `between` suit menu-like rows. */
  readonly align?: "start" | "between" | undefined;
  readonly weight?: "normal" | undefined;
  /** `md` keeps the 8px icon gap on the small sizes. */
  readonly gap?: "md" | undefined;
  readonly shape?: "round" | undefined;
  /** A button floating over content, such as "scroll to end". */
  readonly shadow?: "md" | "subtle" | undefined;
  /** `tight` and `none` narrow the side padding; `text` also drops the height, for a link in text. */
  readonly padding?: "tight" | "none" | "text" | undefined;
  readonly textSize?: "sm" | undefined;
  /** In a flex row the button keeps its width unless it may `grow`, `shrink`, or shrink `first`. */
  readonly flex?: "grow" | "shrink" | "first" | undefined;
  readonly position?: "absolute" | "fixed" | undefined;
}

const ALIGN = { start: "justify-start", between: "justify-between" } as const;
const PADDING = { tight: "px-1.5", none: "px-0", text: "h-auto px-0" } as const;
const SHADOW = { md: "shadow-md", subtle: "shadow-md/5" } as const;
const FLEX = { grow: "flex-1", shrink: "shrink", first: "shrink-[999]" } as const;

/** The button look as a class string, for an `<a>` or a kit part that must look like a button. */
export const buttonClass = (style: Pick<ButtonStyle, "variant" | "size"> = {}): string =>
  `${BASE} ${SIZES[style.size ?? "default"]} ${VARIANTS[style.variant ?? "default"]}`;

const buttonClasses = (style: ButtonStyle): string =>
  mergeClasses(
    BASE,
    SIZES[style.size ?? "default"],
    VARIANTS[style.variant ?? "default"],
    style.align && ALIGN[style.align],
    style.weight === "normal" && "font-normal",
    style.gap === "md" && "gap-2",
    style.shape === "round" && "rounded-full",
    style.shadow && SHADOW[style.shadow],
    style.padding && PADDING[style.padding],
    style.textSize === "sm" && "text-sm",
    style.flex && FLEX[style.flex],
    style.position,
  );

/**
 * A styled button on ui-kit's `Button`. Chain children, attributes and layout classes on the
 * result; pass `element` to stack it on a kit part, such as `menu.trigger({ element: h.button })`.
 */
export const Button = <M, R = never>(
  h: Html.H<M>,
  options: ButtonStyle & {
    readonly onPress?: M | undefined;
    readonly disabled?: boolean | undefined;
    readonly focusableWhenDisabled?: boolean | undefined;
    readonly type?: "button" | "submit" | "reset" | undefined;
    readonly element?: ButtonElement<M, R> | undefined;
  } = {},
): ButtonElement<M, R> =>
  KitButton<M, R>(h, {
    element: (options.element ?? (h.button as ButtonElement<M, R>))
      .attr("data-slot", "button")
      .class(buttonClasses(options)),
    props: {
      disabled: options.disabled,
      focusableWhenDisabled: options.focusableWhenDisabled,
      type: options.type,
    },
    onPress: options.onPress,
  });

/** A link drawn as a button; external links open in a new tab. */
export const LinkButton = <M>(
  h: Html.H<M>,
  options: ButtonStyle & { readonly href: string; readonly external?: boolean | undefined },
) =>
  h.a
    .attr("href", options.href)
    .attr("target", options.external === false ? undefined : "_blank")
    .attr("rel", options.external === false ? undefined : "noreferrer noopener")
    .attr("data-slot", "button")
    .class(buttonClasses(options));

/**
 * A button with ui-kit's press and disabled behaviour but no look, for bespoke controls whose
 * whole style is local (timeline rows, list rows, chips, tab strips). Prefer `Button` variants.
 */
export const PlainButton = <M, R = never>(
  h: Html.H<M>,
  options: {
    readonly onPress?: M | undefined;
    readonly props?:
      | {
          readonly disabled?: boolean | undefined;
          readonly focusableWhenDisabled?: boolean | undefined;
          readonly type?: "button" | "submit" | "reset" | undefined;
        }
      | undefined;
    readonly element?: ButtonElement<M, R> | undefined;
  } = {},
): ButtonElement<M, R> => KitButton<M, R>(h, options);
