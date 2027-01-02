import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { DesktopUpdateStateSchema, type DesktopUpdateState } from "@t3tools/contracts/ipc";
import * as Clock from "effect/Clock";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { managedUpdatesDenial } from "@t3tools/client-runtime/contract-labels";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { Check, CircleArrowUp, Download, RefreshCw, RotateCw } from "lucide";

import { I18n } from "../../../i18n/I18n.ts";
import { messagesFor } from "../../../i18n/messages.ts";
import { DesktopWindow } from "../../../lib/desktop.ts";
import { Button, ConfirmDialog, LucideIcon, PlainButton, Tooltip } from "../../../ui/index.ts";
import * as Toast from "../../../ui/Toast.ts";
import {
  CheckForDesktopUpdate,
  DownloadDesktopUpdate,
  InstallDesktopUpdate,
  installQuestion,
  outcomeToast,
  UpdateOutcome,
  updateCommandLayers,
  updateStateSubscription,
} from "./updateCommands.ts";
import {
  canCheckForUpdate,
  downloadedVersionOf,
  releaseAgeText,
  resolveUpdateAction,
  updateCardTitle,
  updateDisabledReason,
  updateTooltip,
} from "../../../domain/updates/updateLogic.ts";
import {
  CountRunningThreads,
  DismissSettledUpdates,
  everythingCommandLayers,
  machinesSubscription,
  noticesSubscription,
  PostponeRestart,
  providerCheckFailedToast,
  RefreshProviderUpdates,
  RestartToInstall,
  RetryFailedUpdates,
  runSubscription,
  StartUpdateEverything,
} from "./everythingCommands.ts";
import {
  describeUpdateCapsule,
  formatUpdateElapsed,
  resolveRestoredRetry,
  resolveUpdateRunMachineStatus,
  runStatusLabel,
  type UpdateEverythingRun,
  type UpdateRunLocalState,
} from "../../../domain/updates/updateEverything.logic.ts";
import { runningAppVersionOf } from "../../../services/DesktopHost.ts";
import type { FleetMachine } from "../../../services/desktop/UpdateFleet.ts";
import { UpdateEverythingDialog } from "./UpdateEverythingDialog.ts";
import { FleetMachinesSchema, planUpdateEverything, UpdateRunSchema } from "./updatePlan.ts";
import { AppClock, appClockMs } from "../../../lib/appClock.ts";

// Port of apps/web's SidebarUpdatePill: this app's updater (check, download, restart to install,
// release notes in the tooltip) and, when connected machines or providers are behind, the
// "update everything" dialog and its run capsule. In a browser it shows only for the latter.

const SidebarUpdatePillMessage = UiSchema.TaggedEnum({
  ReceivedUpdateState: { state: DesktopUpdateStateSchema },
  PressedUpdate: {},
  ConfirmedInstall: {},
  CancelledInstall: {},
  CompletedUpdateAction: { outcome: UpdateOutcome },
  ReceivedMachines: { machines: FleetMachinesSchema },
  ReceivedRun: { run: UpdateRunSchema, now: Schema.Number },
  ReceivedNotice: {
    type: Schema.Literals(["success", "error"]),
    title: Schema.String,
    description: Schema.optional(Schema.String),
  },
  Ticked: { now: Schema.Number },
  FinishedDialogCheck: {},
  FinishedProviderCheck: { versionsFailed: Schema.Boolean },
  CheckedProviders: { lines: Schema.Array(Schema.String), versionsFailed: Schema.Boolean },
  CountedRunningThreads: { stopped: Schema.Number, continuing: Schema.Number },
  PressedConfirmEverything: {},
  PressedCancelEverything: {},
  PressedRunAction: {},
  PressedRestartToInstall: {},
  Settled: {},
});
type Msg = typeof SidebarUpdatePillMessage.Type;
type H = Html.H<Msg>;

const RING_RADIUS = 14;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

type IconStatus = "idle" | "checking" | "available" | "downloading" | "downloaded" | "everything";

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
        .class(
          // The arc (lucide's first path) starts 15 units in, past the stretch under the badge, so
          // it ends in its own round cap; a ring over it left its tip peeking out.
          "relative grid size-4 place-items-center [&>svg>path:first-child]:[stroke-dasharray:100] [&>svg>path:first-child]:[stroke-dashoffset:-15]",
        )
        .children(
          LucideIcon(h, RotateCw, { size: 16 }),
          h.span
            .class(
              "absolute -right-1 -bottom-1 grid size-2.5 place-items-center rounded-full bg-foreground text-background",
            )
            .children(LucideIcon(h, Check, { size: 10 })),
        );
    case "everything":
      return LucideIcon(h, CircleArrowUp, { size: 16 });
    default:
      // Spins only while a check runs, so nothing repaints at rest.
      return LucideIcon(h, RefreshCw, { size: 16 }).attr(
        "class",
        status === "checking" ? "animate-spin motion-reduce:animate-none" : "",
      );
  }
}

/**
 * apps/web's SidebarUpdateReleaseNotes, read-only: links live in Settings → About. `embedded`
 * sits in a dialog that already scrolls and sets the width.
 */
function ReleaseNotes(h: H, state: DesktopUpdateState, m: M, now: number, embedded = false) {
  const version = downloadedVersionOf(state);
  const releasedAt = state.releaseNotes.find((note) => note.version === version)?.releasedAt;
  return h.div
    .class(
      "flex flex-col text-left text-pretty",
      embedded
        ? ""
        : "max-h-[min(28rem,calc(100vh-6rem))] w-fit max-w-[min(24rem,calc(100vw-2rem))] overflow-y-auto",
    )
    .children(
      h.div.children(
        h.div.class("text-sm leading-5 font-medium").children(updateCardTitle(state, m)),
        version
          ? h.div
              .class("mt-0.5 text-xs leading-4 text-muted-foreground")
              .children(releasedAt ? `${version} · ${releaseAgeText(releasedAt, now, m)}` : version)
          : null,
      ),
      state.releaseNotes.map((note, index) => {
        const generated = note.stats !== undefined || note.intro !== undefined;
        return h.section
          .key(note.version)
          .class("mt-3")
          .children(
            generated
              ? note.version === version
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
                      : m(msg`Changes in ${{ version: note.version }}`),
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

const PillModel = Schema.Struct({
  state: Schema.NullOr(DesktopUpdateStateSchema),
  pending: Schema.Boolean,
  machines: FleetMachinesSchema,
  run: UpdateRunSchema,
  confirming: Schema.Boolean,
  /** Holds the downloaded version the question named, which is the one installed. */
  confirmingInstall: ConfirmDialog.State(Schema.String),
  /** Checks the Update everything dialog started that still run; reopening can start more. */
  dialogChecks: Schema.Number,
  /** The last provider check could not look up versions, so an empty plan is not up to date. */
  providerVersionsFailed: Schema.Boolean,
  running: Schema.NullOr(Schema.Struct({ stopped: Schema.Number, continuing: Schema.Number })),
  now: Schema.Number,
  /** The language when the first machines arrived, for the notices that report a run after this app relaunched. */
  locale: Schema.String,
});
type PillModel = typeof PillModel.Type;

/** What "update everything" would do now, with this app's own update folded in. */
function everythingOf(model: PillModel, m: M) {
  const state = model.state;
  const action = state === null ? "none" : resolveUpdateAction(state);
  const localUpdateVersion =
    state !== null && action !== "none" ? downloadedVersionOf(state) : null;
  const plan = planUpdateEverything({
    machines: model.machines,
    localUpdateVersion,
    appVersion: runningAppVersionOf(state) ?? "",
    m,
  });
  // With nothing else to update, the button still opens the dialog that says why a server is behind.
  const showsRefusalOnly = plan.hasRefusedServer && !plan.hasUpdates && action === "none";
  const runsEverything = (plan.hasUpdates || showsRefusalOnly) && state?.status !== "downloading";
  return {
    action,
    localUpdateVersion,
    plan,
    showsRefusalOnly,
    runsEverything,
    // A local update alone still confirms through the dialog when it would leave servers behind.
    confirmsEverything:
      runsEverything ||
      (localUpdateVersion !== null &&
        state?.status !== "downloading" &&
        plan.rows.some((row) => row.skipped !== null)),
  };
}

const restartIds = (plan: ReturnType<typeof planUpdateEverything>) => ({
  stopped: plan.restarts.filter((machine) => !machine.continuesThreads).map((m) => m.environmentId),
  continuing: plan.restarts
    .filter((machine) => machine.continuesThreads)
    .map((m) => m.environmentId),
});

function runMachineViews(run: UpdateEverythingRun, machines: ReadonlyArray<FleetMachine>, m: M) {
  return run.machines.map((machine) => ({
    machine,
    status: resolveUpdateRunMachineStatus(
      machine,
      machines.find((entry) => entry.environmentId === machine.environmentId)?.updateState ?? {
        status: "idle",
      },
    ),
    restoredRetry: resolveRestoredRetry(machine, machines, m),
  }));
}

/** apps/web's SidebarUpdateCapsule: the run's progress, its next action, and each machine. */
function Capsule(
  h: H,
  model: PillModel,
  run: UpdateEverythingRun,
  icon: ReturnType<typeof StatusIcon>,
  m: M,
) {
  const state = model.state;
  const views = runMachineViews(run, model.machines, m);
  const local: UpdateRunLocalState =
    run.localVersion === null
      ? null
      : state?.status === "downloading"
        ? { status: "downloading", percent: state.downloadPercent }
        : { status: "waiting" };
  const view = describeUpdateCapsule(run, views, local, model.now, m);
  const restartSeconds =
    run.phase === "countdown" && run.restartAt !== null
      ? Math.max(0, Math.ceil((run.restartAt - model.now) / 1000))
      : null;
  const actionLabel =
    view.action === "later"
      ? m(msg("Later"))
      : view.action === "retry"
        ? m(msg("Retry"))
        : m(msg("Dismiss"));
  const canRestart =
    run.localVersion === null && state !== null && resolveUpdateAction(state) === "install";
  const details = h.div.class("flex min-w-56 flex-col gap-1 text-left text-xs").children(
    run.localVersion !== null
      ? h.div
          .class("flex items-center justify-between gap-3")
          .children(
            h.span.children(m(msg("This app"))),
            h.span
              .class("text-muted-foreground tabular-nums")
              .children(
                restartSeconds !== null
                  ? m(msg`Restart in ${{ seconds: restartSeconds }}s`)
                  : local?.status === "downloading"
                    ? m(msg("downloading"))
                    : m(msg("waiting")),
              ),
          )
      : null,
    views.map(({ machine, status }) =>
      h.div
        .key(machine.environmentId)
        .class("flex min-w-0 flex-col")
        .children(
          h.div
            .class("flex items-center justify-between gap-3")
            .children(
              h.span.attr("dir", "auto").class("truncate").children(machine.label),
              h.span
                .class(
                  "shrink-0 tabular-nums",
                  status === "failed" ? "text-destructive" : "text-muted-foreground",
                )
                .children(
                  runStatusLabel(status, m),
                  status !== "done" && status !== "failed" && status !== "waiting"
                    ? ` ${formatUpdateElapsed(model.now - machine.startedAt, m)}`
                    : "",
                ),
            ),
          machine.failure === null
            ? null
            : h.span.class("break-words text-muted-foreground").children(machine.failure),
        ),
    ),
  );
  return h.div
    .class(
      "ml-auto flex h-8 min-w-8 flex-1 items-center justify-end gap-1 rounded-full bg-sidebar-control-surface pl-3 text-sidebar-foreground",
      view.tone === "slow" ? "ring-1 ring-warning/40 ring-inset" : "",
      view.tone === "failed" ? "ring-1 ring-destructive/40 ring-inset" : "",
    )
    .attr("data-update-capsule", view.tone)
    .children(
      Tooltip.Trigger(h, {
        key: "update-run",
        label: details,
        side: "top",
        render: (trigger) =>
          trigger(h.button.attr("type", "button"))
            .class("min-w-0 flex-1 truncate text-start text-xs")
            .children(
              h.span.class(view.tone === "failed" ? "text-destructive" : "").children(view.label),
              view.slow
                ? h.span.class("text-warning tabular-nums").children(` ${view.slow.elapsed}`)
                : null,
            ),
      }),
      canRestart
        ? Button(h, {
            size: "xs",
            variant: "outline",
            onPress: SidebarUpdatePillMessage.PressedRestartToInstall(),
          }).children(m(msg("Restart to update")))
        : null,
      view.action === null
        ? null
        : PlainButton(h, { onPress: SidebarUpdatePillMessage.PressedRunAction() })
            .class(
              "shrink-0 cursor-pointer px-1.5 text-xs underline decoration-muted-foreground/60 underline-offset-3 hover:decoration-current",
            )
            .children(actionLabel),
      h.span.class("grid size-8 shrink-0 place-items-center").children(icon),
    );
}

export const SidebarUpdatePill = Html.component({
  name: "SidebarUpdatePill",
  model: PillModel,
  message: SidebarUpdatePillMessage,
  reads: { now: AppClock, i18n: I18n, desktop: DesktopWindow },
  // Fleet machines and the run hold live state; they come back from the subscriptions.
  restore: false,
})
  .make({
    init: () => ({
      locale: "",
      state: null,
      pending: false,
      machines: [],
      run: null,
      confirming: false,
      confirmingInstall: null,
      dialogChecks: 0,
      providerVersionsFailed: false,
      running: null,
      now: 0,
    }),
    subscriptions: ({ model }) => [
      // A browser's desktop host has no update state to stream.
      updateStateSubscription("desktop-update-state", (state) =>
        SidebarUpdatePillMessage.ReceivedUpdateState({ state }),
      ),
      machinesSubscription("update-machines", (machines) =>
        SidebarUpdatePillMessage.ReceivedMachines({ machines }),
      ),
      runSubscription("update-run", (run, now) =>
        SidebarUpdatePillMessage.ReceivedRun({ run, now }),
      ),
      ...(model.locale === ""
        ? []
        : [
            noticesSubscription("update-notices", model.locale, (notice) =>
              SidebarUpdatePillMessage.ReceivedNotice(notice),
            ),
          ]),
      // Ticks only while a run shows its countdown or elapsed times.
      ...(model.run !== null
        ? [
            Subscription.make(
              "update-run-clock",
              Stream.fromSchedule(
                Schedule.spaced(model.run.phase === "countdown" ? "1 second" : "30 seconds"),
              ).pipe(
                Stream.mapEffect(() => Clock.currentTimeMillis),
                Stream.map((now) => SidebarUpdatePillMessage.Ticked({ now })),
              ),
            ),
          ]
        : []),
    ],
    update: {
      ReceivedUpdateState: ($, { state }) => $.evolve({ state }),
      ReceivedMachines: ($, { machines }) =>
        $.evolve({ machines, locale: (locale) => locale || $.reads.i18n.locale }),
      ReceivedRun: ($, { run, now }) =>
        $.evolve({
          run,
          now: (shown) => ((run?.restartAt ?? null) !== null ? now : shown || now),
        }),
      Ticked: ($, { now }) => $.evolve({ now }),
      ReceivedNotice: ($, notice) =>
        $.send(
          Toast.Owner,
          Toast.add({
            id: "update-everything",
            variant: notice.type,
            title: notice.title,
            description: notice.description,
          }),
        ),
      PressedUpdate: ($) => {
        const { state, pending } = $.model;
        if (pending || $.model.run !== null) return $.model;
        const locale = $.reads.i18n.locale;
        const everything = everythingOf($.model, messagesFor(locale));
        if (everything.confirmsEverything) {
          // Machines that still cache an older latest version add their rows while it is open.
          // With no app update on offer, a newer build found now adds this app's row too.
          const checksApp =
            $.reads.desktop && everything.action === "none" && canCheckForUpdate(state);
          // apps/web: it says it is checking until every check it started ends.
          const finished = () => SidebarUpdatePillMessage.FinishedDialogCheck();
          const opened = $.evolve({
            confirming: true,
            dialogChecks: (count) => count + (checksApp ? 2 : 1),
            running: null,
          });
          const checked = checksApp
            ? opened.run(CheckForDesktopUpdate.make({ locale }).pipe(Command.map(finished)))
            : opened;
          return checked
            .run(
              RefreshProviderUpdates.make({ locale: null }).pipe(
                Command.map(({ versionsFailed }) =>
                  SidebarUpdatePillMessage.FinishedProviderCheck({ versionsFailed }),
                ),
              ),
            )
            .run(
              CountRunningThreads.make(restartIds(everything.plan)).pipe(
                Command.map((counts) => SidebarUpdatePillMessage.CountedRunningThreads(counts)),
              ),
            );
        }
        if (state === null) return $.model;
        const action = resolveUpdateAction(state);
        if (action === "none" && !canCheckForUpdate(state)) return $.model;
        const completed = (outcome: UpdateOutcome) =>
          SidebarUpdatePillMessage.CompletedUpdateAction({ outcome });
        const started = $.evolve({ pending: true });
        if (action === "download") {
          return started.run(DownloadDesktopUpdate.make({ locale }).pipe(Command.map(completed)));
        }
        const version = downloadedVersionOf(state);
        if (action === "install" && version !== null) {
          return $.evolve({
            confirmingInstall: ConfirmDialog.opened(
              installQuestion(state, messagesFor(locale)),
              version,
            ),
          });
        }
        // A check also looks for provider updates, as apps/web's does.
        return started
          .run(CheckForDesktopUpdate.make({ locale }).pipe(Command.map(completed)))
          .run(
            RefreshProviderUpdates.make({ locale }).pipe(
              Command.map(({ lines, versionsFailed }) =>
                SidebarUpdatePillMessage.CheckedProviders({ lines, versionsFailed }),
              ),
            ),
          );
      },
      ConfirmedInstall: ($) => {
        const expectedVersion = $.model.confirmingInstall?.subject;
        if (expectedVersion === undefined) return $.model;
        return $.evolve({ confirmingInstall: ConfirmDialog.closed, pending: true }).run(
          InstallDesktopUpdate.make({ locale: $.reads.i18n.locale, expectedVersion }).pipe(
            Command.map((outcome) => SidebarUpdatePillMessage.CompletedUpdateAction({ outcome })),
          ),
        );
      },
      CancelledInstall: ($) => $.evolve({ confirmingInstall: ConfirmDialog.closed }),
      CompletedUpdateAction: ($, { outcome }) => {
        const toast = outcomeToast(outcome, messagesFor($.reads.i18n.locale));
        const step = $.evolve({ pending: false });
        return toast === null ? step : step.send(Toast.Owner, toast);
      },
      FinishedDialogCheck: ($) => $.evolve({ dialogChecks: (count) => Math.max(0, count - 1) }),
      FinishedProviderCheck: ($, { versionsFailed }) =>
        $.evolve({
          dialogChecks: (count) => Math.max(0, count - 1),
          providerVersionsFailed: versionsFailed,
        }),
      CheckedProviders: ($, { lines, versionsFailed }) =>
        lines.length === 0
          ? $.evolve({ providerVersionsFailed: versionsFailed })
          : $.evolve({ providerVersionsFailed: versionsFailed }).send(
              Toast.Owner,
              providerCheckFailedToast(messagesFor($.reads.i18n.locale), lines),
            ),
      CountedRunningThreads: ($, counts) => $.evolve({ running: counts }),
      PressedCancelEverything: ($) => $.evolve({ confirming: false }),
      PressedConfirmEverything: ($) => {
        if (!$.model.confirming) return $.model;
        const locale = $.reads.i18n.locale;
        const everything = everythingOf($.model, messagesFor(locale));
        if (!everything.plan.hasUpdates && everything.localUpdateVersion === null) return $.model;
        return $.evolve({ confirming: false }).run(
          StartUpdateEverything.make({
            locale,
            local:
              !$.reads.desktop || everything.action === "none"
                ? "none"
                : everything.action === "download"
                  ? "download"
                  : "install",
            localUpdateVersion: everything.localUpdateVersion,
          }).pipe(Command.map(() => SidebarUpdatePillMessage.Settled())),
        );
      },
      PressedRunAction: ($) => {
        const run = $.model.run;
        if (run === null) return $.model;
        const locale = $.reads.i18n.locale;
        const m = messagesFor(locale);
        const view = describeUpdateCapsule(
          run,
          runMachineViews(run, $.model.machines, m),
          null,
          $.model.now,
          m,
        );
        const done = Command.map(() => SidebarUpdatePillMessage.Settled());
        if (view.action === "later") return $.run(PostponeRestart.make({}).pipe(done));
        if (view.action === "retry") return $.run(RetryFailedUpdates.make({ locale }).pipe(done));
        return $.run(DismissSettledUpdates.make({}).pipe(done));
      },
      PressedRestartToInstall: ($) =>
        $.run(
          RestartToInstall.make({ locale: $.reads.i18n.locale }).pipe(
            Command.map(() => SidebarUpdatePillMessage.Settled()),
          ),
        ),
      Settled: ($) => $.model,
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const { state, pending } = model;
      const everything = everythingOf(model, m);
      const { runsEverything } = everything;
      // An open confirmation outlives the control, so a refresh that drops every update keeps it.
      const everythingDialog = UpdateEverythingDialog(h, {
        key: "update-everything",
        open: model.confirming,
        m,
        version: everything.plan.version,
        serversOnly: everything.localUpdateVersion === null,
        releaseNotes:
          everything.localUpdateVersion !== null && state !== null && state.releaseNotes.length > 0
            ? [ReleaseNotes(h, state, m, appClockMs(h.reads.now), true)]
            : null,
        providerCount: everything.plan.providerCount,
        rows: everything.plan.rows,
        notes:
          everything.plan.uncheckedProvidersNote === null
            ? []
            : [everything.plan.uncheckedProvidersNote],
        running: model.running,
        checking: model.dialogChecks > 0,
        checkFailed:
          state?.status === "error" ||
          model.providerVersionsFailed ||
          everything.plan.uncheckedProvidersNote !== null,
        onConfirm: SidebarUpdatePillMessage.PressedConfirmEverything(),
        onClose: SidebarUpdatePillMessage.PressedCancelEverything(),
      });
      const dialog = [
        everythingDialog,
        ConfirmDialog.Root(h, {
          key: "confirm-install",
          m,
          state: model.confirmingInstall,
          // apps/web: read the changelog before restarting into the update.
          details:
            state !== null && state.releaseNotes.length > 0
              ? [
                  h.section
                    .attr("aria-label", m(msg("Update release notes")))
                    .class("border-t pt-3")
                    .children(ReleaseNotes(h, state, m, appClockMs(h.reads.now), true)),
                ]
              : null,
          onConfirm: SidebarUpdatePillMessage.ConfirmedInstall(),
          onCancel: SidebarUpdatePillMessage.CancelledInstall(),
        }),
      ];
      if (!h.reads.desktop && !runsEverything && model.run === null) {
        return h.span.class("contents").children(dialog);
      }
      const appStatus = iconStatusOf(state, pending);
      const status: IconStatus =
        appStatus === "checking" || appStatus === "downloading"
          ? appStatus
          : model.run !== null
            ? model.run.localVersion !== null && everything.action === "install"
              ? "downloaded"
              : "everything"
            : runsEverything
              ? "everything"
              : appStatus;
      if (model.run !== null) {
        return h.div
          .class("ml-auto flex min-w-8 flex-1")
          .children(
            Capsule(h, model, model.run, StatusIcon(h, status, state?.downloadPercent ?? null), m),
            dialog,
          );
      }
      const action = state === null ? "none" : resolveUpdateAction(state);
      const showsUpdate = action !== "none" || status === "downloading" || runsEverything;
      // apps/web: an idle button that can never check for updates is not drawn.
      if (
        !showsUpdate &&
        status !== "checking" &&
        (state === null ||
          managedUpdatesDenial(model.machines[0]?.serverConfig?.managedPolicy, m) !== undefined ||
          updateDisabledReason(state, m) !== null)
      ) {
        return h.span.class("contents").children(dialog);
      }
      // A failed check leaves no offer to show, so the idle button says why.
      const idleDetail =
        !showsUpdate && status !== "checking" && state?.status === "error"
          ? updateTooltip(state, m)
          : null;
      const disabled = runsEverything
        ? pending
        : pending ||
          status === "checking" ||
          status === "downloading" ||
          (!showsUpdate && !canCheckForUpdate(state));
      const tooltip = runsEverything
        ? everything.showsRefusalOnly
          ? m(msg("Update available"))
          : everything.plan.summary
        : showsUpdate && state !== null
          ? updateTooltip(state, m)
          : status === "checking"
            ? m(msg("Checking for updates…"))
            : m(msg("Check for updates"));
      const label =
        idleDetail === null ? tooltip : m(msg`${{ tooltip }}: ${{ detail: idleDetail }}`);
      const tipContent =
        showsUpdate && state !== null && state.releaseNotes.length > 0
          ? ReleaseNotes(h, state, m, appClockMs(h.reads.now))
          : idleDetail !== null
            ? h.div
                .class("text-left")
                .children(
                  h.div.class("font-medium").children(tooltip),
                  h.div.class("text-muted-foreground").children(idleDetail),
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
        dialog,
      );
    },
  })
  .pipe(Component.provide([...updateCommandLayers, ...everythingCommandLayers]));
