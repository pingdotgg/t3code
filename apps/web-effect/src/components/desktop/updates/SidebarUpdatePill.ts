import { Command, Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { DesktopUpdateStateSchema, type DesktopUpdateState } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import { Check, Download, RefreshCw, RotateCw } from "lucide";

import { I18n } from "../../../i18n/I18n.ts";
import { messagesFor } from "../../../i18n/messages.ts";
import { isElectron } from "../../../lib/desktop.ts";
import { LucideIcon, PlainButton, Tooltip } from "../../../ui/index.ts";
import * as Toast from "../../../ui/Toast.ts";
import {
  CheckForDesktopUpdate,
  DownloadDesktopUpdate,
  InstallDesktopUpdate,
  outcomeToast,
  UpdateOutcome,
  updateCommandLayers,
  updateStateSubscription,
} from "./updateCommands.ts";
import {
  canCheckForUpdate,
  releaseAgeText,
  resolveUpdateAction,
  updateDisabledReason,
  updateTooltip,
} from "./updateLogic.ts";

// Port of apps/web's SidebarUpdatePill for this app's own updater: check, download, then
// restart to install, with the release notes in the tooltip. apps/web's "update everything"
// run (servers and providers) is not part of it. Render it only when `isElectron`.

const SidebarUpdatePillMessage = UiSchema.TaggedEnum({
  ReceivedUpdateState: { state: DesktopUpdateStateSchema },
  PressedUpdate: {},
  CompletedUpdateAction: { outcome: UpdateOutcome },
});
type Msg = typeof SidebarUpdatePillMessage.Type;
type H = Html.H<Msg>;

const RING_RADIUS = 14;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

type IconStatus = "idle" | "checking" | "available" | "downloading" | "downloaded";

function iconStatusOf(state: DesktopUpdateState | null, pending: boolean): IconStatus {
  if (state?.status === "checking") return "checking";
  if (state?.status === "downloading") return "downloading";
  const action = state === null ? "none" : resolveUpdateAction(state);
  if (action === "install") return "downloaded";
  if (action === "download") return "available";
  return pending ? "checking" : "idle";
}

function StatusIcon(h: H, status: IconStatus, percent: number | null) {
  switch (status) {
    case "available":
      return h.span
        .class("relative grid size-4 place-items-center")
        .children(
          LucideIcon(h, Download, { size: 16 }),
          h.span
            .attr("aria-hidden", "true")
            .class(
              "absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-current ring-2 ring-sidebar-control-surface",
            ),
        );
    case "downloading": {
      const clamped = percent === null || !Number.isFinite(percent) ? 0 : Math.min(100, percent);
      const offset = RING_CIRCUMFERENCE * (1 - Math.max(0, clamped) / 100);
      const ring = (extra: Record<string, string>) =>
        h.el("circle").attrs({
          cx: "16",
          cy: "16",
          r: String(RING_RADIUS),
          fill: "none",
          "stroke-width": "1.5",
          ...extra,
        });
      return h.span.class("relative grid size-8 place-items-center").children(
        h
          .el("svg")
          .attrs({ viewBox: "0 0 32 32", "aria-hidden": "true" })
          .attr("class", "pointer-events-none absolute inset-0 size-full -rotate-90")
          .children(
            ring({ class: "stroke-current/22" }),
            ring({
              stroke: "currentColor",
              "stroke-dasharray": String(RING_CIRCUMFERENCE),
              "stroke-dashoffset": String(offset),
              "stroke-linecap": "round",
              class:
                "transition-[stroke-dashoffset] duration-300 ease-out motion-reduce:transition-none",
            }),
          ),
        LucideIcon(h, Download, { size: 16 }),
      );
    }
    case "downloaded":
      return h.span
        .class("relative grid size-4 place-items-center")
        .children(
          LucideIcon(h, RotateCw, { size: 16 }),
          h.span
            .class(
              "absolute -right-1 -bottom-1 grid size-2.5 place-items-center rounded-full bg-foreground text-background ring-2 ring-background",
            )
            .children(LucideIcon(h, Check, { size: 10 })),
        );
    default:
      // Spins only while a check runs, so nothing repaints at rest.
      return LucideIcon(h, RefreshCw, { size: 16 }).attr(
        "class",
        status === "checking" ? "animate-spin motion-reduce:animate-none" : "",
      );
  }
}

/** apps/web's SidebarUpdateReleaseNotes, read-only: links live in Settings → About. */
function ReleaseNotes(h: H, state: DesktopUpdateState, tooltip: string, m: MFunctionType) {
  const now = Date.now();
  const releasedAt = state.releaseNotes.find(
    (note) => note.version === state.availableVersion,
  )?.releasedAt;
  return h.div
    .class(
      "flex max-h-[min(28rem,calc(100vh-6rem))] w-fit max-w-[min(24rem,calc(100vw-2rem))] flex-col overflow-y-auto text-left text-pretty",
    )
    .children(
      state.status === "available"
        ? h.div.children(
            h.div
              .class("whitespace-nowrap text-sm leading-5 font-medium")
              .children(m(msg("Update ready to download"))),
            state.availableVersion
              ? h.div
                  .class("mt-0.5 text-xs leading-4 text-muted-foreground")
                  .children(
                    releasedAt
                      ? `${state.availableVersion} · ${releaseAgeText(releasedAt, now, m)}`
                      : state.availableVersion,
                  )
              : null,
          )
        : h.div.class("text-sm leading-5 font-medium").children(tooltip),
      state.releaseNotes.map((note, index) => {
        const generated = note.stats !== undefined || note.intro !== undefined;
        return h.section
          .key(note.version)
          .class("mt-3")
          .children(
            generated
              ? note.version === state.availableVersion
                ? null
                : h.h3
                    .class("mb-1 text-xs leading-4 font-medium text-muted-foreground")
                    .children(
                      note.releasedAt
                        ? `${note.version} · ${releaseAgeText(note.releasedAt, now, m)}`
                        : note.version,
                    )
              : h.h3
                  .class("mb-2 text-foreground text-xs leading-4 font-semibold")
                  .children(
                    index === 0
                      ? m(msg("What's changed"))
                      : m(msg("Changes in {version}", { version: note.version })),
                  ),
            note.intro
              ? h.p.class("break-words text-xs leading-5").children(note.intro)
              : note.items.length > 0
                ? h.ul.class("space-y-1.5 pl-4 text-xs leading-5 opacity-90").children(
                    note.items.map((item, itemIndex) => {
                      const highlight = /^\*\*([^*]+)\*\* (.+)$/.exec(item);
                      return h.li
                        .key(`${itemIndex}`)
                        .class("list-disc break-words")
                        .children(
                          highlight
                            ? [h.strong.children(highlight[1] ?? ""), ` ${highlight[2] ?? ""}`]
                            : item,
                        );
                    }),
                  )
                : null,
            note.footer
              ? h.p.class("mt-2 text-xs leading-5 font-semibold").children(note.footer)
              : null,
          );
      }),
    );
}

export const SidebarUpdatePill = Html.component({
  name: "SidebarUpdatePill",
  model: Schema.Struct({
    state: Schema.NullOr(DesktopUpdateStateSchema),
    pending: Schema.Boolean,
  }),
  message: SidebarUpdatePillMessage,
  reads: { i18n: I18n },
})
  .make({
    init: () => ({ state: null, pending: false }),
    subscriptions: () =>
      isElectron
        ? [
            updateStateSubscription("desktop-update-state", (state) =>
              SidebarUpdatePillMessage.ReceivedUpdateState({ state }),
            ),
          ]
        : [],
    update: {
      ReceivedUpdateState: ($, { state }) => $.evolve({ state }),
      PressedUpdate: ($) => {
        const { state, pending } = $.model;
        if (pending || state === null) return $.model;
        const locale = $.reads.i18n.locale;
        const action = resolveUpdateAction(state);
        if (action === "none" && !canCheckForUpdate(state)) return $.model;
        const completed = (outcome: UpdateOutcome) =>
          SidebarUpdatePillMessage.CompletedUpdateAction({ outcome });
        const started = $.evolve({ pending: true });
        if (action === "download") {
          return started.run(DownloadDesktopUpdate.make({ locale }).pipe(Command.map(completed)));
        }
        if (action === "install") {
          return started.run(
            InstallDesktopUpdate.make({ locale, state }).pipe(Command.map(completed)),
          );
        }
        return started.run(CheckForDesktopUpdate.make({ locale }).pipe(Command.map(completed)));
      },
      CompletedUpdateAction: ($, { outcome }) => {
        const toast = outcomeToast(outcome, messagesFor($.reads.i18n.locale));
        const step = $.evolve({ pending: false });
        return toast === null ? step : step.send(Toast.Owner, toast);
      },
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const { state, pending } = model;
      const status = iconStatusOf(state, pending);
      const action = state === null ? "none" : resolveUpdateAction(state);
      const showsUpdate = action !== "none" || status === "downloading";
      const disabledReason = showsUpdate ? null : updateDisabledReason(state, m);
      const disabled =
        pending ||
        status === "checking" ||
        status === "downloading" ||
        (!showsUpdate && !canCheckForUpdate(state));
      const tooltip =
        showsUpdate && state !== null
          ? updateTooltip(state, m)
          : status === "checking"
            ? m(msg("Checking for updates…"))
            : disabledReason !== null
              ? m(msg("Updates unavailable"))
              : m(msg("Check for updates"));
      const label =
        disabledReason === null
          ? tooltip
          : m(msg("{tooltip}: {detail}", { tooltip, detail: disabledReason }));
      const tipContent =
        showsUpdate && state !== null && state.releaseNotes.length > 0
          ? ReleaseNotes(h, state, tooltip, m)
          : disabledReason !== null
            ? h.div
                .class("text-left")
                .children(
                  h.div.class("font-medium").children(tooltip),
                  h.div.class("text-muted-foreground").children(disabledReason),
                )
            : h.span.class("whitespace-pre-line").children(tooltip);
      return h.div.class("ml-auto shrink-0").children(
        Tooltip.Trigger(h, {
          key: "desktop-update",
          label: tipContent,
          side: "top",
          variant: showsUpdate ? "glass" : "default",
          render: (trigger) =>
            trigger(
              PlainButton(h, { onPress: SidebarUpdatePillMessage.PressedUpdate() })
                .attr("aria-label", label)
                .attr("aria-disabled", disabled ? "true" : undefined)
                .attr("data-update-status", status)
                .class(
                  "inline-flex size-8 items-center justify-center rounded-full outline-hidden ring-ring transition-colors focus-visible:ring-2 focus-visible:ring-inset",
                  disabled ? "cursor-not-allowed" : "cursor-pointer",
                  showsUpdate
                    ? "bg-sidebar-control-surface text-sidebar-foreground hover:bg-sidebar-row-hover"
                    : "text-(--sidebar-icon-color) hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
                  disabled && !showsUpdate ? "opacity-60" : "",
                )
                .children(StatusIcon(h, status, state?.downloadPercent ?? null)),
            ),
        }),
      );
    },
  })
  .pipe(Component.provide([...updateCommandLayers]));
