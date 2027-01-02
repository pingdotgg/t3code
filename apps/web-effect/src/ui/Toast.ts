import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as View from "effect/ui/View";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Html from "effect/ui/html/Html";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { mSource, msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import { ToastData, ToastProvider as KitToastProvider, type ToastItem } from "effect/ui/kit";
import { ChevronDown, ChevronUp, CircleAlert, CircleCheck, Info, TriangleAlert, X } from "lucide";

import { Button } from "./Button.ts";
import { CopyButton } from "./CopyButton.ts";
import { Kbd } from "./Kbd.ts";
import { LucideIcon } from "./Lucide.ts";
import { Spinner } from "./Spinner.ts";

import { mergeClasses } from "./internal.ts";

// App renders `Toast.Provider(h, { children: [...app] })` once at the root. Any `update` below it
// posts with `$.send(Toast.Owner, Toast.add({ id, title, variant }))`, and closes with
// `$.send(Toast.Owner, Toast.close(id))`. The look follows apps/web's toast.tsx at its default
// top-right position.

const OWNER_REQUESTS = ["RequestedAdd", "RequestedUpdate", "RequestedClose"] as const;

/**
 * What senders post to: the kit's provider in App, or a pop-out's relay to it. A key, so the
 * pop-out's root can own it too.
 */
export const Owner = Component.sharedKey({
  name: "Toasts",
  schema: Schema.Struct({}),
  message: KitToastProvider.receives,
  receives: OWNER_REQUESTS,
});

const OwnerRelay = Html.component({
  name: "Toasts",
  model: Schema.Null,
  message: KitToastProvider.receives,
  shares: { key: Owner, value: () => ({}), schema: Schema.Struct({}), receives: OWNER_REQUESTS },
  restore: false,
}).make({
  init: () => null,
  update: ($, request) => $.send(KitToastProvider, request),
});

export type ToastVariant = "default" | "success" | "error" | "warning" | "info" | "loading";

export interface ToastInput {
  /** The sender's id: posting it again replaces the toast, `close(id)` removes it. */
  readonly id: string;
  readonly title?: string | undefined;
  readonly description?: string | undefined;
  readonly variant?: ToastVariant | undefined;
  /** Milliseconds; `0` keeps it until closed. Loading toasts never time out. */
  readonly timeout?: number | undefined;
  readonly priority?: "low" | "high" | undefined;
  /**
   * apps/web's dismissAfterVisibleMs, for scoped toasts: closes it once it has been on screen,
   * with the page visible and focused, this long.
   */
  readonly dismissAfterVisibleMs?: number | undefined;
  /**
   * The description is written for the user and must be read whole, so a long error keeps it
   * unclamped, as apps/web's `fullDescription`.
   */
  readonly fullDescription?: boolean | undefined;
  /**
   * Entries listed below the description, each a name in code type with an optional key cap
   * and a line about it, as apps/web's keybindings warning lists rejected entries.
   */
  readonly items?: ReadonlyArray<ToastItemLine> | undefined;
}

const ToastItemLine = Schema.Struct({
  label: Schema.optional(Schema.String),
  shortcut: Schema.optional(Schema.String),
  text: Schema.String,
});
export type ToastItemLine = typeof ToastItemLine.Type;

/** What the look reads back from a toast's kit `data`, as apps/web's ThreadToastData. */
const ToastExtras = Schema.Struct({
  fullDescription: Schema.optional(Schema.Boolean),
  items: Schema.optional(Schema.Array(ToastItemLine)),
});
const isToastExtras = Schema.is(ToastExtras);

const extrasOf = (
  fullDescription: boolean | undefined,
  items: ReadonlyArray<ToastItemLine> | undefined,
) =>
  fullDescription !== true && (items === undefined || items.length === 0)
    ? undefined
    : {
        ...(fullDescription === true ? { fullDescription } : {}),
        ...(items === undefined || items.length === 0 ? {} : { items }),
      };

/** The request that shows a toast, for `$.send(Toast.Owner, ...)`. */
export const add = (toast: ToastInput) =>
  ({
    _tag: "RequestedAdd",
    toast: {
      id: toast.id,
      title: toast.title,
      description: toast.description,
      type: toast.variant ?? "default",
      timeout: toast.timeout,
      priority: toast.priority,
      data: extrasOf(toast.fullDescription, toast.items),
    },
  }) as const;

/** The request that changes a showing toast, such as a loading toast whose work finished. */
export const update = (id: string, changes: Omit<ToastInput, "id">) =>
  ({
    _tag: "RequestedUpdate",
    id,
    title: changes.title,
    description: changes.description,
    type: changes.variant,
    timeout: changes.timeout,
    priority: changes.priority,
    data: extrasOf(changes.fullDescription, changes.items),
  }) as const;

export const close = (id: string) => ({ _tag: "RequestedClose", id }) as const;

// apps/web's thread-scoped toasts render only while their thread is open, keeping their timer.
// The kit stacks every toast it holds, so a scoped toast is in it only while its scope is open,
// leaving and coming back without a transition, as apps/web just stops drawing it. Senders post
// `$.send(Toast.ScopedOwner, Toast.addScoped(scope, toast))`.

// The kit's own default, which App's provider keeps.
const DEFAULT_TIMEOUT = 5000;

const ScopedMessage = UiSchema.TaggedEnum({
  RequestedScopedAdd: {
    scope: Schema.NullOr(Schema.String),
    toast: ToastData,
    dismissAfterVisibleMs: Schema.optional(Schema.Number),
  },
  RequestedScopedClose: { id: Schema.String },
  ChangedScope: { scope: Schema.NullOr(Schema.String), at: Schema.Number },
  ChangedExpanded: { expanded: Schema.Boolean, at: Schema.Number },
  StampedPosted: { id: Schema.String, at: Schema.Number },
  FocusedWindow: {},
  BlurredWindow: {},
  ChangedVisibility: { visible: Schema.Boolean },
  StampedAttention: { at: Schema.Number },
  ElapsedVisibleTime: { id: Schema.String },
});

const SCOPED_REQUESTS = ["RequestedScopedAdd", "RequestedScopedClose"] as const;

const ScopedKey = Component.sharedKey({
  name: "ScopedToasts",
  schema: Schema.Struct({}),
  message: ScopedMessage,
  receives: SCOPED_REQUESTS,
});

/**
 * `left`: what its timer has left, null for none (yet); `since`: when it last started running,
 * null while paused. `visibleLeft`: apps/web's dismissAfterVisibleMs, the time it must still be
 * seen before it closes, null for none; `visibleSince`: when that time last started counting.
 */
const ScopedEntry = Schema.Struct({
  /** Null for every scope: a toast that shows everywhere but still times its visible time. */
  scope: Schema.NullOr(Schema.String),
  toast: ToastData,
  left: Schema.NullOr(Schema.Number),
  since: Schema.NullOr(Schema.Number),
  visibleLeft: Schema.NullOr(Schema.Number),
  visibleSince: Schema.NullOr(Schema.Number),
});
type ScopedEntry = typeof ScopedEntry.Type;

const ScopedModel = Schema.Struct({
  waiting: Schema.Array(ScopedEntry),
  shown: Schema.Array(ScopedEntry),
  expanded: Schema.Boolean,
  windowFocused: Schema.Boolean,
  pageVisible: Schema.Boolean,
});
type ScopedModel = typeof ScopedModel.Type;

const StampPosted = Command.make(
  "t3/ui/StampScopedToast",
  { args: { id: Schema.String } },
  ({ id }) => Effect.map(Clock.currentTimeMillis, (at) => ({ id, at })),
);

const StampAttention = Command.make("t3/ui/StampToastAttention", {}, () =>
  Effect.map(Clock.currentTimeMillis, (at) => ScopedMessage.StampedAttention({ at })),
);

// One wait per toast: a new one replaces it, and a pause interrupts it.
const WaitVisibleTime = Command.make(
  "t3/ui/WaitVisibleToastTime",
  { args: { id: Schema.String, ms: Schema.Number }, mode: "switch", group: ["id"] },
  ({ id, ms }) => Effect.as(Effect.sleep(ms), ScopedMessage.ElapsedVisibleTime({ id })),
);

/** What its timer has left at `at`. */
const leftAt = (entry: ScopedEntry, at: number): number | null =>
  entry.left === null ? null : entry.since === null ? entry.left : entry.left - (at - entry.since);

/** The toast shown again at `at`, with the time its timer has left, or null once it ran out. */
const reshown = (entry: ScopedEntry, at: number): ScopedEntry | null => {
  const left = leftAt(entry, at);
  if (left === null) return entry;
  return left <= 0 ? null : { ...entry, toast: { ...entry.toast, timeout: left } };
};

const pauseVisible = (entry: ScopedEntry, at: number): ScopedEntry =>
  entry.visibleLeft === null || entry.visibleSince === null
    ? entry
    : {
        ...entry,
        visibleLeft: Math.max(0, entry.visibleLeft - (at - entry.visibleSince)),
        visibleSince: null,
      };

type Timing = Pick<ScopedModel, "waiting" | "shown" | "expanded" | "windowFocused" | "pageVisible">;

/**
 * apps/web's manager timers at `at`: shown or hidden, they pause while the stack is expanded (a
 * swipe expands it) or the window is away and resume with what was left, as the kit's do for the
 * shown ones. Visible time counts while drawn, visible and focused.
 */
const settleTimers = (model: Timing, at: number) => {
  const running = !model.expanded && model.windowFocused;
  const onScreen = model.windowFocused && model.pageVisible;
  const commands: Array<
    ReturnType<typeof WaitVisibleTime.make> | ReturnType<typeof Command.interrupt>
  > = [];
  const time = (entry: ScopedEntry): ScopedEntry => {
    if (entry.left === null || running === (entry.since !== null)) return entry;
    if (running) return { ...entry, since: at };
    return { ...entry, left: Math.max(0, leftAt(entry, at) ?? 0), since: null };
  };
  const pause = (entry: ScopedEntry) => {
    if (entry.visibleSince !== null) {
      commands.push(Command.interrupt(WaitVisibleTime, { id: entry.toast.id }));
    }
    return pauseVisible(entry, at);
  };
  const shown = model.shown.map((entry) => {
    const timed = time(entry);
    if (!onScreen) return pause(timed);
    if (timed.visibleLeft === null || timed.visibleSince !== null) return timed;
    commands.push(WaitVisibleTime.make({ id: timed.toast.id, ms: timed.visibleLeft }));
    return { ...timed, visibleSince: at };
  });
  const waiting = model.waiting.map((entry) => pause(time(entry)));
  return { fields: { shown, waiting }, commands };
};

/** Whether a toast posted for `scope` shows while `open` is the open scope. */
const inScope = (scope: string | null, open: string | null) => scope === null || scope === open;

/** Shows or hides a scoped toast without the kit's transition, as apps/web's filter does. */
const reveal = (toast: ToastData) => ({ _tag: "RequestedAdd", toast, instant: true }) as const;
const conceal = (id: string) => ({ _tag: "RequestedClose", id, instant: true }) as const;

/** Shows `toast` only while `scope` (e.g. a thread key) is the open one; null shows it everywhere. */
export const addScoped = (scope: string | null, toast: ToastInput) =>
  ({
    _tag: "RequestedScopedAdd",
    scope,
    toast: add(toast).toast,
    dismissAfterVisibleMs: toast.dismissAfterVisibleMs,
  }) as const;

/** Closes a scoped toast, shown or waiting. */
export const closeScoped = (id: string) => ({ _tag: "RequestedScopedClose", id }) as const;

/**
 * The relay App draws below `Provider`, with the open thread's key as `scope`, the ids of the
 * toasts the kit holds as `toasts`, so one the user closed does not come back, and whether the
 * stack is `expanded` or a toast is being swiped, either of which pauses the timers (Base UI's
 * swipe expands the stack).
 */
export const ScopedOwner = Html.component({
  name: "ScopedToasts",
  props: Schema.Struct({
    scope: Schema.NullOr(Schema.String),
    toasts: Schema.optional(Schema.Array(Schema.String)),
    expanded: Schema.optional(Schema.Boolean),
  }),
  model: ScopedModel,
  message: ScopedMessage,
  shares: {
    key: ScopedKey,
    value: () => ({}),
    schema: Schema.Struct({}),
    receives: SCOPED_REQUESTS,
  },
  restore: false,
}).make({
  init: () => ({
    waiting: [],
    shown: [],
    expanded: false,
    windowFocused: true,
    pageVisible: true,
  }),
  update: {
    RequestedScopedAdd: ($, { scope, toast, dismissAfterVisibleMs }) => {
      const others = (entries: ReadonlyArray<ScopedEntry>) =>
        entries.filter((entry) => entry.toast.id !== toast.id);
      const entry: ScopedEntry = {
        scope,
        toast,
        left: null,
        since: null,
        visibleLeft:
          dismissAfterVisibleMs === undefined || dismissAfterVisibleMs <= 0
            ? null
            : dismissAfterVisibleMs,
        visibleSince: null,
      };
      // apps/web's manager starts the timer when the toast is posted, shown or not.
      return (
        inScope(scope, $.props.scope)
          ? $.evolve({
              shown: [...others($.model.shown), entry],
              waiting: others($.model.waiting),
            }).send(Owner, { _tag: "RequestedAdd", toast })
          : $.evolve({ waiting: [...others($.model.waiting), entry] })
      ).run(
        Command.interrupt(WaitVisibleTime, { id: toast.id }),
        StampPosted.make({ id: toast.id }).pipe(
          Command.map((stamped) => ScopedMessage.StampedPosted(stamped)),
        ),
      );
    },
    StampedPosted: ($, { id, at }) => {
      const running = !$.model.expanded && $.model.windowFocused;
      const stamp = (entry: ScopedEntry): ScopedEntry => {
        const timeout = entry.toast.timeout ?? DEFAULT_TIMEOUT;
        return entry.toast.id !== id ||
          entry.left !== null ||
          entry.toast.type === "loading" ||
          timeout <= 0
          ? entry
          : { ...entry, left: timeout, since: running ? at : null };
      };
      const { fields, commands } = settleTimers(
        { ...$.model, shown: $.model.shown.map(stamp), waiting: $.model.waiting.map(stamp) },
        at,
      );
      return $.evolve(fields).run(...commands);
    },
    RequestedScopedClose: ($, { id }) => {
      const wasShown = $.model.shown.some((entry) => entry.toast.id === id);
      const step = $.evolve({
        shown: $.model.shown.filter((entry) => entry.toast.id !== id),
        waiting: $.model.waiting.filter((entry) => entry.toast.id !== id),
      }).run(Command.interrupt(WaitVisibleTime, { id }));
      return wasShown ? step.send(Owner, close(id)) : step;
    },
    // apps/web closes it with the manager once it has been seen for long enough.
    ElapsedVisibleTime: ($, { id }) => {
      if (!$.model.shown.some((entry) => entry.toast.id === id && entry.visibleSince !== null)) {
        return $.model;
      }
      return $.evolve({
        shown: $.model.shown.filter((entry) => entry.toast.id !== id),
      }).send(Owner, close(id));
    },
    FocusedWindow: ($) => $.evolve({ windowFocused: true }).run(StampAttention.make({})),
    BlurredWindow: ($) => $.evolve({ windowFocused: false }).run(StampAttention.make({})),
    ChangedVisibility: ($, { visible }) =>
      $.evolve({ pageVisible: visible }).run(StampAttention.make({})),
    StampedAttention: ($, { at }) => {
      const { fields, commands } = settleTimers($.model, at);
      return $.evolve(fields).run(...commands);
    },
    ChangedExpanded: ($, { expanded, at }) => {
      const { fields, commands } = settleTimers({ ...$.model, expanded }, at);
      return $.evolve({ ...fields, expanded }).run(...commands);
    },
    // Leaving a scope hides its toasts until it opens again; opening one shows its toasts.
    ChangedScope: ($, { scope, at }) => {
      const live = $.props.toasts;
      const leaving = $.model.shown.filter((entry) => !inScope(entry.scope, scope));
      // One the kit no longer holds was closed by the user or its timer.
      const kept = leaving.filter((entry) => live === undefined || live.includes(entry.toast.id));
      const coming = $.model.waiting
        .filter((entry) => entry.scope === scope)
        .flatMap((entry) => {
          const shown = reshown(entry, at);
          return shown === null ? [] : [shown];
        });
      const requests = [
        ...leaving.map((entry) => conceal(entry.toast.id)),
        ...coming.map((entry) => reveal(entry.toast)),
      ];
      const { fields, commands } = settleTimers(
        {
          ...$.model,
          shown: [...$.model.shown.filter((entry) => inScope(entry.scope, scope)), ...coming],
          waiting: [
            ...$.model.waiting.filter(
              (entry) => entry.scope !== scope && reshown(entry, at) !== null,
            ),
            ...kept.map((entry) => pauseVisible(entry, at)),
          ],
        },
        at,
      );
      const next = $.evolve(fields).run(
        ...leaving.flatMap((entry) =>
          entry.visibleSince === null
            ? []
            : [Command.interrupt(WaitVisibleTime, { id: entry.toast.id })],
        ),
        ...commands,
      );
      const [head, ...rest] = requests;
      if (head === undefined) return next;
      let step = next.send(Owner, head);
      for (const request of rest) step = step.send(Owner, request);
      return step;
    },
  },
  subscriptions: ({ props }) => [
    Subscription.make("scope", [props.scope], ([scope]) =>
      Stream.fromEffect(
        Effect.map(Clock.currentTimeMillis, (at) => ScopedMessage.ChangedScope({ scope, at })),
      ),
    ),
    Subscription.make("expanded", [props.expanded ?? false], ([expanded]) =>
      Stream.fromEffect(
        Effect.map(Clock.currentTimeMillis, (at) =>
          ScopedMessage.ChangedExpanded({ expanded, at }),
        ),
      ),
    ),
    // apps/web's manager pauses while the window is away, and counts visible time only while
    // the page is visible and focused.
    HtmlSubscription.onWindow("focus", ScopedMessage.FocusedWindow()),
    HtmlSubscription.onWindow("blur", ScopedMessage.BlurredWindow()),
    HtmlSubscription.onVisibility((visible) => ScopedMessage.ChangedVisibility({ visible })),
  ],
});

const VIEWPORT =
  "fixed inset-auto top-[calc(var(--toast-inset)+var(--toast-header-offset))] right-(--toast-inset) m-0 flex w-[calc(100%-var(--toast-inset)*2)] max-w-90 overflow-visible border-0 bg-transparent p-0 outline-none [--toast-header-offset:var(--workspace-topbar-height)] [--toast-inset:--spacing(4)] sm:[--toast-inset:--spacing(8)]";

// apps/web's Toast.Root classes resolved for `data-position="top-right"`, including its swipe:
// the kit sets `--toast-swipe-movement-*` while a drag follows the pointer, and
// `data-swipe-direction` on a dismissing swipe so the exit continues that way. Literal strings, so
// Tailwind sees each class.
const ROOT = [
  "dropdown-glass absolute top-0 right-0 bottom-auto left-auto z-[calc(9999-var(--toast-index))] w-full origin-top overflow-visible select-none rounded-lg text-popover-foreground shadow-xl shadow-black/25 [transition:transform_.5s_cubic-bezier(.22,1,.36,1),opacity_.5s,height_.15s] motion-reduce:transition-none after:absolute after:top-full after:left-0 after:h-[calc(var(--toast-gap)+1px)] after:w-full [--toast-gap:--spacing(3)] [--toast-peek:--spacing(3)] [--toast-scale:calc(max(0,1-(var(--toast-index)*.1)))] [--toast-shrink:calc(1-var(--toast-scale))]",
  "[--toast-calc-offset-y:calc(var(--toast-offset-y)+var(--toast-index)*var(--toast-gap)+var(--toast-swipe-movement-y,0px))]",
  "transform-[translateX(var(--toast-swipe-movement-x,0px))_translateY(calc(var(--toast-swipe-movement-y,0px)+(var(--toast-index)*var(--toast-peek))+(var(--toast-shrink)*var(--toast-calc-height))))_scale(var(--toast-scale))]",
  "data-limited:opacity-0",
  "data-expanded:transform-[translateX(var(--toast-swipe-movement-x,0px))_translateY(var(--toast-calc-offset-y))]",
  "data-starting-style:transform-[translateX(calc(100%+var(--toast-inset)))_translateY(var(--toast-calc-offset-y))]",
  "data-ending-style:opacity-0",
  "data-ending-style:not-data-limited:not-data-swipe-direction:transform-[translateX(calc(100%+var(--toast-inset)))_translateY(var(--toast-calc-offset-y))]",
  "data-ending-style:data-[swipe-direction=right]:transform-[translateX(calc(var(--toast-swipe-movement-x,0px)+100%+var(--toast-inset)))_translateY(var(--toast-calc-offset-y))]",
  "data-ending-style:data-[swipe-direction=up]:transform-[translateY(calc(var(--toast-swipe-movement-y,0px)-100%-var(--toast-inset)))]",
].join(" ");

/** apps/web's top-right toasts swipe away to the right or up. */
const SWIPE_DIRECTIONS = ["right", "up"] as const;

const FRONT =
  "h-auto [--toast-calc-height:max(var(--toast-frontmost-height,var(--toast-height)),var(--toast-height))]";

const BEHIND =
  "not-data-expanded:h-(--toast-calc-height) not-data-expanded:[--toast-calc-height:var(--toast-frontmost-height)] data-expanded:h-auto data-expanded:[--toast-calc-height:max(var(--toast-frontmost-height,var(--toast-height)),var(--toast-height))]";

// overflow-x:clip keeps vertical overflow visible; hidden would force overflow-y:auto.
const CONTENT =
  "pointer-events-auto flex min-h-0 items-center justify-between gap-1.5 overflow-y-visible py-3 pl-3.5 text-sm transition-opacity duration-250 [overflow-x:clip] data-expanded:opacity-100 data-behind:not-data-expanded:pointer-events-none data-behind:not-data-expanded:opacity-0";

const CLOSE_ORB =
  "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full border border-border/60 bg-popover/92 text-muted-foreground shadow-sm outline-none backdrop-blur-sm transition-[color,background-color,box-shadow] hover:bg-popover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background";

const ERROR_DESCRIPTION_CLAMP_MIN_CHARS = 180;

const LongErrorToggleMessage = UiSchema.TaggedEnum({ Toggled: {} });

/**
 * apps/web's ToastLongErrorDescription toggle: Show more lifts a long error's four-line clamp.
 * The description is its sibling, so the open state reaches it through `aria-expanded`.
 */
const LongErrorToggle = Html.component({
  name: "ToastLongErrorToggle",
  props: Schema.Struct({ expandLabel: Schema.String, collapseLabel: Schema.String }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: LongErrorToggleMessage,
  restore: false,
}).make({
  init: () => ({ open: false }),
  update: { Toggled: ($) => $.evolve({ open: (open) => !open }) },
  view: (h, model) =>
    h.button
      .attr("type", "button")
      .attr("data-slot", "toast-expand")
      .attr("aria-expanded", model.open ? "true" : "false")
      .class(
        "inline-flex cursor-pointer items-center gap-1 rounded-md py-0.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground",
      )
      .on("click", LongErrorToggleMessage.Toggled())
      .children(
        LucideIcon(h, model.open ? ChevronUp : ChevronDown, { size: 14, strokeWidth: 2.25 }).attr(
          "class",
          "size-3.5 shrink-0 opacity-80",
        ),
        model.open ? h.props.collapseLabel : h.props.expandLabel,
      ),
});

// The description while its sibling toggle is open: scrollable instead of clamped.
const LONG_ERROR_OPEN =
  "[&:has([data-slot=toast-expand][aria-expanded=true])_[data-slot=toast-description]]:line-clamp-none [&:has([data-slot=toast-expand][aria-expanded=true])_[data-slot=toast-description]]:max-h-48 [&:has([data-slot=toast-expand][aria-expanded=true])_[data-slot=toast-description]]:overflow-y-auto [&:has([data-slot=toast-expand][aria-expanded=true])_[data-slot=toast-description]]:overscroll-contain [&:has([data-slot=toast-expand][aria-expanded=true])_[data-slot=toast-description]]:pr-0.5";

const TYPE_ICONS = {
  error: { node: CircleAlert, tone: "text-destructive" },
  info: { node: Info, tone: "text-info" },
  success: { node: CircleCheck, tone: "text-success" },
  warning: { node: TriangleAlert, tone: "text-warning" },
} as const;

const TypeIcon = <M>(h: Html.H<M>, type: string | undefined) => {
  if (type === "loading") {
    return h.div
      .attr("data-slot", "toast-icon")
      .class("flex h-lh w-4 shrink-0 items-center justify-center opacity-80")
      .children(Spinner(h, { size: 16 }));
  }
  const icon = type === undefined ? undefined : TYPE_ICONS[type as keyof typeof TYPE_ICONS];
  if (icon === undefined) return null;
  return h.div
    .attr("data-slot", "toast-icon")
    .class("[&>svg]:h-lh [&>svg]:w-4 [&_svg]:pointer-events-none [&_svg]:shrink-0")
    .children(LucideIcon(h, icon.node).attr("class", icon.tone));
};

/** apps/web's KeybindingIssueSummary: a name and key cap over its line, or the line alone. */
const ToastItemRow = <M>(h: Html.H<M>, item: ToastItemLine) =>
  item.label === undefined
    ? h.span.class("mt-1.5 block wrap-break-word text-xs").children(item.text)
    : h.span
        .class("mt-1.5 block")
        .children(
          h.span
            .class("flex min-w-0 items-center gap-1.5 text-foreground")
            .children(
              h.span.class("truncate font-mono text-xs").children(item.label),
              item.shortcut === undefined
                ? null
                : h.span
                    .class("flex max-w-1/2 shrink-0")
                    .children(Kbd(h).children(h.span.class("truncate").children(item.shortcut))),
            ),
          h.span.class("block wrap-break-word text-xs").children(item.text),
        );

export interface ToastAction<M> {
  readonly label: string;
  readonly onPress: M;
  /** A secondary action's look; outline unless apps/web draws it ghost. */
  readonly variant?: "outline" | "ghost" | undefined;
  /** Shown but not pressable, such as while the action runs. */
  readonly disabled?: boolean | undefined;
}

/**
 * The provider plus its viewport, drawn after `children`. `action` adds a button to a toast,
 * `leadingIcon` replaces its type's icon; `onDismissed` hears the user closing one (close
 * button, Escape or its timeout).
 */
export const Provider = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    /**
     * Given a function, it gets the ids of the toasts the kit holds and whether the stack is
     * expanded or a toast is being swiped, which pause the timers, for `ScopedOwner`.
     */
    readonly children: C | ((toasts: ReadonlyArray<string>, expanded: boolean) => C);
    readonly timeout?: number | undefined;
    readonly limit?: number | undefined;
    /** One button, or several in order (the last one is the primary action, the others outline). */
    readonly action?:
      | ((toast: ToastItem) => ToastAction<M> | ReadonlyArray<ToastAction<M>> | null)
      | undefined;
    readonly leadingIcon?:
      | ((toast: ToastItem) => ReturnType<typeof LucideIcon<M>> | null)
      | undefined;
    readonly onDismissed?: ((id: string) => M | undefined) | undefined;
    /** Resolves this primitive's own copy; pass `messagesFor(h.reads.i18n.locale)`. */
    readonly resolve?: Messages | undefined;
  },
) => {
  const { action, leadingIcon, onDismissed } = options;
  const m = options.resolve ?? mSource;
  return KitToastProvider(h, {
    // Base UI pauses on window blur only, not while the page is hidden with the window focused.
    props: {
      timeout: options.timeout,
      limit: options.limit,
      swipeDirections: SWIPE_DIRECTIONS,
      pauseWhenHidden: false,
    },
    onEmit: (event) => onDismissed?.(event.id),
    view: (toastProvider) =>
      OwnerRelay(h, {
        view: () =>
          h.div.class("contents").children(
            typeof options.children === "function"
              ? options.children(
                  toastProvider.toasts
                    .filter((toast) => toast.transitionStatus !== "ending")
                    .map((toast) => toast.id),
                  toastProvider.expanded || toastProvider.swiping,
                )
              : options.children,
            toastProvider
              .viewport(h.div.attr("data-slot", "toast-viewport").class(mergeClasses(VIEWPORT)))
              .attr(
                "aria-label",
                m(msg({ context: "screen reader name of the toast area" })`Notifications`),
              )
              .children(
                toastProvider.toasts.map((toast, index) => {
                  const requested = action?.(toast) ?? null;
                  const actions: ReadonlyArray<ToastAction<M>> =
                    requested === null ? [] : "label" in requested ? [requested] : requested;
                  const button = actions.at(-1) ?? null;
                  const extras = actions.slice(0, -1);
                  // apps/web's "stacked-end" layout: several actions sit in their own row below.
                  const stacked = extras.length > 0;
                  const fullDescription =
                    isToastExtras(toast.data) && toast.data.fullDescription === true;
                  const items = isToastExtras(toast.data) ? (toast.data.items ?? []) : [];
                  const type = toast.type;
                  const copyText =
                    type === "error" && toast.description !== undefined ? toast.description : null;
                  const trailing = button !== null || copyText !== null;
                  // apps/web: a long error clamps to four lines with Show more, unless it asked
                  // to be shown whole.
                  const longError =
                    !fullDescription &&
                    copyText !== null &&
                    copyText.length >= ERROR_DESCRIPTION_CLAMP_MIN_CHARS;
                  const description = (clamp: string | null) =>
                    toastProvider
                      .description({
                        element: h.div
                          .attr("data-slot", "toast-description")
                          .class(
                            "min-w-0 select-text wrap-break-word text-muted-foreground",
                            clamp ?? "",
                          ),
                        toast,
                      })
                      .children(toast.description);
                  const icon = leadingIcon?.(toast) ?? null;
                  return toastProvider
                    .root({
                      element: h.div
                        .attr("data-slot", "toast")
                        .class(mergeClasses(`${ROOT} ${index > 0 ? BEHIND : FRONT}`)),
                      toast,
                    })
                    .children(
                      h.div.class("absolute -top-1.5 -right-1.5 z-20").children(
                        toastProvider
                          .close({
                            element: h.button
                              .attr("data-slot", "toast-close")
                              .attr("aria-label", m(msg("Dismiss notification")))
                              .class(CLOSE_ORB),
                            toast,
                          })
                          .children(LucideIcon(h, X, { size: 12, strokeWidth: 2.25 })),
                      ),
                      toastProvider
                        .content({
                          element: h.div.class(
                            CONTENT,
                            stacked ? "flex-wrap pr-3.5" : trailing ? "pr-6" : "pr-3.5",
                          ),
                          toast,
                        })
                        .children(
                          h.div
                            .class(
                              "flex min-h-0 min-w-0 flex-col gap-0.5",
                              stacked ? "basis-full pr-5" : "flex-1",
                            )
                            .children(
                              h.div.class("flex min-w-0 gap-2", !trailing && "pr-6").children(
                                icon === null
                                  ? TypeIcon(h, type)
                                  : h.div
                                      .attr("data-slot", "toast-icon")
                                      .class("flex h-lh w-4 shrink-0 items-center justify-center")
                                      .children(icon),
                                toast.title === undefined
                                  ? null
                                  : toastProvider
                                      .title({
                                        element: h.div
                                          .attr("data-slot", "toast-title")
                                          .class("min-w-0 wrap-break-word font-medium"),
                                        toast,
                                      })
                                      .children(toast.title),
                              ),
                              toast.description === undefined
                                ? null
                                : longError
                                  ? h.div.class("min-w-0", LONG_ERROR_OPEN).children(
                                      description("line-clamp-4"),
                                      LongErrorToggle(h, {
                                        key: `expand:${toast.id}`,
                                        props: {
                                          expandLabel: m(msg("Show more")),
                                          collapseLabel: m(msg("Show less")),
                                        },
                                      }),
                                    )
                                  : description(null),
                              items.length === 0
                                ? null
                                : h.div
                                    .attr("data-slot", "toast-items")
                                    .class("min-w-0 text-muted-foreground")
                                    .children(items.map((item) => ToastItemRow(h, item))),
                            ),
                          trailing &&
                            h.div
                              .class(
                                "flex items-center gap-1.5",
                                stacked ? "w-full justify-end pt-1.5" : "shrink-0",
                              )
                              .children(
                                copyText !== null &&
                                  CopyButton(h, {
                                    key: `copy:${toast.id}`,
                                    text: copyText,
                                    label: m(msg("Copy error")),
                                    variant: "ghost-muted",
                                    size: "icon-micro",
                                    iconOnly: true,
                                  }),
                                extras.map((extra, extraIndex) =>
                                  Button(h, {
                                    variant: extra.variant ?? "outline",
                                    size: "xs",
                                    onPress: extra.onPress,
                                    disabled: extra.disabled,
                                  })
                                    .key(`extra:${extraIndex}`)
                                    .attr("data-slot", "toast-secondary-action")
                                    .class("shrink-0")
                                    .children(extra.label),
                                ),
                                button !== null &&
                                  Button(h, {
                                    variant: "default",
                                    size: "xs",
                                    onPress: button.onPress,
                                    disabled: button.disabled,
                                    element: toastProvider.action({
                                      element: h.button.attr("data-slot", "toast-action"),
                                      toast,
                                    }),
                                  })
                                    .class("shrink-0")
                                    .children(button.label),
                              ),
                        ),
                    );
                }),
              ),
          ),
      }),
  });
};

type ForwardedRequest =
  | Component.Shared.Receives<typeof Owner>
  | Component.Shared.Receives<typeof ScopedKey>;

/**
 * Toasts posted in another root, such as a thread pop-out's, on their way to App's owners. App
 * provides it and renders `ForwardedRelay` below its `ScopedOwner`; the other root renders
 * `ForwardingOwners`.
 */
export class ToastForwarding extends Context.Service<
  ToastForwarding,
  {
    readonly post: (request: ForwardedRequest) => Effect.Effect<void>;
    readonly requests: Stream.Stream<ForwardedRequest>;
  }
>()("@t3tools/web-effect/ui/Toast/ToastForwarding") {
  static readonly layer = Layer.effect(
    ToastForwarding,
    Effect.map(Queue.unbounded<ForwardedRequest>(), (queue) =>
      ToastForwarding.of({
        post: Effect.fn("ToastForwarding.post")(function* (request: ForwardedRequest) {
          yield* Queue.offer(queue, request);
        }),
        requests: Stream.fromQueue(queue),
      }),
    ),
  );
}

const ForwardedRequestSchema = Schema.Union([Owner.receives, ScopedKey.receives]);

class Forward extends Command.Service<Forward>()("t3/ui/ForwardToast", {
  args: { request: ForwardedRequestSchema },
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ToastForwarding,
      (forwarding) =>
        ({ request }) =>
          Effect.as(forwarding.post(request), Component.noop),
    ),
  );
}

/** What App provides for `ToastForwarding`, so another root's toasts reach it. */
export const forwardingLayer = Forward.layer.pipe(Layer.provideMerge(ToastForwarding.layer));

const ForwardingOwner = Html.component({
  name: "Toasts",
  model: Schema.Null,
  message: KitToastProvider.receives,
  shares: { key: Owner, value: () => ({}), schema: Schema.Struct({}), receives: OWNER_REQUESTS },
  restore: false,
}).make({
  init: () => null,
  update: ($, request) => $.run(Forward.make({ request })),
});

const ForwardingScopedOwner = Html.component({
  name: "ScopedToasts",
  model: Schema.Null,
  message: ScopedKey.receives,
  shares: {
    key: ScopedKey,
    value: () => ({}),
    schema: Schema.Struct({}),
    receives: SCOPED_REQUESTS,
  },
  restore: false,
}).make({
  init: () => null,
  update: ($, request) => $.run(Forward.make({ request })),
});

/** Owns the toasts posted in `view` and hands them to App's owners through `ToastForwarding`. */
export const ForwardingOwners = <M, R>(h: Html.H<M>, view: () => View.Content<M, R>) =>
  ForwardingOwner(h, { view: () => ForwardingScopedOwner(h, { view }) });

const forwarded = [
  Subscription.make(
    "ToastForwarding",
    Stream.unwrap(ToastForwarding.useSync((forwarding) => forwarding.requests)),
  ),
];

/** Passes forwarded toasts to the owners above it. Render it once, below App's `ScopedOwner`. */
export const ForwardedRelay = Html.component({
  name: "ForwardedToastRelay",
  model: Schema.Null,
  message: ForwardedRequestSchema,
}).make({
  init: () => null,
  update: ($, request) =>
    request._tag === "RequestedScopedAdd" || request._tag === "RequestedScopedClose"
      ? $.send(ScopedKey, request)
      : $.send(Owner, request),
  subscriptions: () => forwarded,
  view: () => View.text(""),
});
