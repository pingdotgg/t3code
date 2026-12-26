import type * as Html from "effect/ui/html/Html";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { UsageProviderKind } from "@t3tools/contracts/usage";
import { msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";
import { ChevronDown, CircleAlert, Pin, PinOff, SlidersHorizontal } from "lucide";

import { shortcutLabelForCommand } from "../../lib/keybindings.ts";
import { Button, LucideIcon, Menu } from "../../ui/index.ts";
import {
  isPinnedSectionBoundary,
  PinShortcutPressed,
} from "../settings/connections/environmentPin.ts";
import { BreadcrumbText, INLINE_BUTTON_CLASS } from "../workflows/breadcrumb.ts";
import { UsageMessage } from "../../domain/usage/usageModel.ts";
import { ProviderMark } from "./UsageOverview.ts";
import { PROVIDER_ORDER, PROVIDER_PRESENTATION } from "./usagePresentation.ts";

type H = Html.H<UsageMessage>;

export const ALL_ENVIRONMENTS = "\u0000all";
export const MODEL_PRICES = "\u0000model-prices";

const CHEVRON_CLASS = {
  "usage-environment":
    "size-3.5 shrink-0 text-muted-foreground opacity-60 transition-opacity group-hover/usage-environment:opacity-100 group-focus-visible/usage-environment:opacity-100 group-data-popup-open/usage-environment:opacity-100",
  "usage-provider":
    "size-3.5 shrink-0 text-muted-foreground opacity-60 transition-opacity group-hover/usage-provider:opacity-100 group-focus-visible/usage-provider:opacity-100 group-data-popup-open/usage-provider:opacity-100",
} as const;

const chevron = (h: H, group: keyof typeof CHEVRON_CLASS) =>
  LucideIcon(h, ChevronDown, { size: 14 }).attr("class", CHEVRON_CLASS[group]);

export interface EnvironmentRow {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pinned: boolean;
  readonly checked: boolean;
  readonly status: string;
  readonly failed: boolean;
}

// apps/web's ProjectPinButton beside the row, so pressing it does not tick the environment.
const pinToggle = (h: H, m: M, row: EnvironmentRow, shortcut: string | null) => {
  const action = row.pinned
    ? m(msg`Unpin ${{ name: row.label }}`)
    : m(msg`Pin ${{ name: row.label }}`);
  return Button(h, {
    // apps/web's pin buttons take no focus from a press, which would leave the menu.
    element: h.button.on("mousedown", () => undefined, { preventDefault: "always" }),
    variant: "ghost-muted",
    size: "icon-xs",
    onPress: UsageMessage.PressedPinEnvironment({
      environmentId: row.environmentId,
      pinned: !row.pinned,
    }),
  })
    .attr("tabindex", "-1")
    .attr("aria-label", action)
    .attr("title", shortcut === null ? action : m(msg`${{ action }} (${{ shortcut }})`))
    .class(
      "group/pin shrink-0",
      row.pinned ? "" : "opacity-0 group-hover/row:opacity-100 pointer-coarse:opacity-100",
    )
    .children(
      row.pinned
        ? [
            h.span
              .key("pin")
              .class("inline-flex group-hover/pin:hidden")
              .children(LucideIcon(h, Pin, { size: 14 })),
            h.span
              .key("unpin")
              .class("hidden group-hover/pin:inline-flex")
              .children(LucideIcon(h, PinOff, { size: 14 })),
          ]
        : LucideIcon(h, Pin, { size: 14 }),
    );
};

/** apps/web's UsageEnvironmentFilter: which environments add up, their scan state and model prices. */
export const EnvironmentFilter = (
  h: H,
  options: {
    readonly m: M;
    readonly open: boolean;
    readonly label: string;
    readonly allSelected: boolean;
    readonly rows: ReadonlyArray<EnvironmentRow>;
    readonly showUsageStatus: boolean;
    readonly hasIssue: boolean;
    readonly isPartial: boolean;
    /** apps/web's UsageCoverageNotice lines: failed environments and shared transcript folders. */
    readonly coverage: ReadonlyArray<string>;
    /** The highlighted row's key, which the thread pin shortcut pins. */
    readonly highlighted: string | null;
    readonly keybindings: ResolvedKeybindingsConfig;
  },
) => {
  const { m } = options;
  const pinShortcut = shortcutLabelForCommand("thread.pin", { keybindings: options.keybindings });
  const pinHighlighted = () => {
    const row = options.rows.find((candidate) => candidate.key === options.highlighted);
    return row === undefined
      ? Component.noop
      : UsageMessage.PressedPinEnvironment({
          environmentId: row.environmentId,
          pinned: !row.pinned,
        });
  };
  return Menu.Root(h, {
    key: "environments",
    props: {
      open: options.open,
      align: "start",
      sideOffset: 4,
      items: [
        {
          value: ALL_ENVIRONMENTS,
          label: m(msg("All environments")),
          checked: options.allSelected,
        },
        ...options.rows.map((row) => ({ value: row.key, label: row.label, checked: row.checked })),
        { value: MODEL_PRICES, label: m(msg("Model prices")) },
      ],
    },
    onEmit: Menu.events(h, {
      onOpen: () => UsageMessage.RequestedOpenEnvironmentMenu(),
      onClose: () => UsageMessage.RequestedCloseEnvironmentMenu(),
      onPick: (value) => UsageMessage.PickedEnvironmentMenuItem({ value }),
      onHighlight: (value) => UsageMessage.HighlightedEnvironmentRow({ value }),
    }),
    view: (menu) =>
      h.div.class("contents").children(
        menu
          .trigger({ element: h.button.attr("type", "button") })
          .attr("data-slot", "inline-button")
          .class(INLINE_BUTTON_CLASS, "group/usage-environment min-w-0 max-w-full")
          .children(
            BreadcrumbText(h).children(options.label),
            h.span
              .class("flex size-3.5 shrink-0 items-center justify-center text-muted-foreground")
              .children(
                options.showUsageStatus && options.hasIssue
                  ? h.span
                      .attr("role", "img")
                      .attr("aria-label", m(msg("Some environments could not report usage")))
                      .class("inline-flex text-warning-foreground")
                      .children(LucideIcon(h, CircleAlert, { size: 14 }).attr("class", "size-3.5"))
                  : chevron(h, "usage-environment"),
              ),
          ),
        Menu.Popup(h, menu).children(
          h.div
            .class("contents")
            .onMount(
              PinShortcutPressed({ keybindings: options.keybindings }).pipe(
                Mount.map(pinHighlighted),
              ),
            )
            .children(
              Menu.CheckboxItem(h, menu, {
                value: ALL_ENVIRONMENTS,
                closeOnClick: false,
              }).children(m(msg("All environments"))),
              Menu.Separator(h, menu),
              options.rows.map((row, index) =>
                h.div
                  .key(row.key)
                  .attr("role", "none")
                  .class("group/row flex min-w-0 flex-col")
                  .children(
                    isPinnedSectionBoundary(options.rows, index, (candidate) => candidate.pinned)
                      ? Menu.Separator(h, menu)
                      : null,
                    h.div
                      .attr("role", "none")
                      .class("flex min-w-0 items-center gap-1")
                      .children(
                        Menu.CheckboxItem(h, menu, {
                          value: row.key,
                          closeOnClick: false,
                        })
                          .class("min-w-0 flex-1")
                          .children(
                            h.span
                              .class("flex min-w-0 items-center gap-3")
                              .children(
                                h.span.class("min-w-0 flex-1 truncate").children(row.label),
                                options.showUsageStatus
                                  ? h.span
                                      .class(
                                        "shrink-0 text-xs text-muted-foreground",
                                        row.failed ? "text-destructive" : "",
                                      )
                                      .children(row.status)
                                  : null,
                              ),
                          ),
                        pinToggle(h, options.m, row, pinShortcut),
                      ),
                  ),
              ),
              options.rows.length === 0
                ? h.p
                    .class("px-2 py-2 text-xs text-muted-foreground")
                    .children(m(msg("No environments connected.")))
                : null,
              options.showUsageStatus && options.isPartial
                ? h.p
                    .class("px-2 py-2 text-xs text-muted-foreground")
                    .children(m(msg("Totals are partial while selected environments scan.")))
                : null,
              options.showUsageStatus && options.coverage.length > 0
                ? h.div
                    .class(
                      "flex flex-col gap-1 border-t border-border px-2 py-2 text-xs text-muted-foreground",
                    )
                    .children(options.coverage.map((line) => h.span.key(line).children(line)))
                : null,
              Menu.Separator(h, menu),
              Menu.Item(h, menu, { value: MODEL_PRICES }).children(
                LucideIcon(h, SlidersHorizontal, { size: 16 }),
                m(msg("Model prices")),
              ),
            ),
        ),
      ),
  });
};

/** apps/web's UsageProviderFilter: which providers count. */
export const ProviderFilter = (
  h: H,
  options: {
    readonly m: M;
    readonly open: boolean;
    readonly hidden: ReadonlySet<UsageProviderKind>;
  },
) => {
  const { m, hidden } = options;
  const visible = PROVIDER_ORDER.filter((provider) => !hidden.has(provider));
  const label =
    visible.length === PROVIDER_ORDER.length
      ? m(msg("All providers"))
      : visible.length === 0
        ? m(msg("No providers"))
        : visible.length === 1
          ? PROVIDER_PRESENTATION[visible[0] ?? "codex"].label
          : m(
              msg`${plural({ count: visible.length }, { one: part`${{ count: visible.length }} providers`, other: part`${{ count: visible.length }} providers` })}`,
            );
  return Menu.Root(h, {
    key: "providers",
    props: {
      open: options.open,
      align: "start",
      sideOffset: 4,
      items: [
        { value: "all", label: m(msg("All providers")), checked: hidden.size === 0 },
        ...PROVIDER_ORDER.map((provider) => ({
          value: provider,
          label: PROVIDER_PRESENTATION[provider].label,
          checked: !hidden.has(provider),
        })),
      ],
    },
    onEmit: Menu.events(h, {
      onOpen: () => UsageMessage.RequestedOpenProviderMenu(),
      onClose: () => UsageMessage.RequestedCloseProviderMenu(),
      onPick: (value) => UsageMessage.PickedProviderMenuItem({ value }),
    }),
    view: (menu) =>
      h.div.class("contents").children(
        menu
          .trigger({ element: h.button.attr("type", "button") })
          .attr("data-slot", "inline-button")
          .class(INLINE_BUTTON_CLASS, "group/usage-provider min-w-0 max-w-full")
          .children(h.span.class("min-w-0 truncate").children(label), chevron(h, "usage-provider")),
        Menu.Popup(h, menu).children(
          Menu.CheckboxItem(h, menu, {
            value: "all",
            closeOnClick: false,
          }).children(m(msg("All providers"))),
          Menu.Separator(h, menu),
          PROVIDER_ORDER.map((provider) =>
            Menu.CheckboxItem(h, menu, {
              value: provider,
              closeOnClick: false,
            })
              .key(provider)
              .children(
                h.span
                  .class("flex min-w-0 items-center gap-2")
                  .children(
                    ProviderMark(h, provider, 14),
                    h.span.class("truncate").children(PROVIDER_PRESENTATION[provider].label),
                  ),
              ),
          ),
        ),
      ),
  });
};
