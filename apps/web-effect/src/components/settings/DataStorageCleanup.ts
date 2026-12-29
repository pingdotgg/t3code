import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import {
  databaseReclaimMinutes,
  shouldRecommendDatabaseCompaction,
  StorageCleanupReport,
  type StorageCleanupReportEntry,
} from "@t3tools/contracts/settings";
import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as SettingsDataApi from "../../services/SettingsDataApi.ts";
import { LiveShells } from "../../queries/LiveShells.ts";
import { AppRoute, threadRoute } from "../../routes.ts";
import { storedJson } from "../../lib/storage.ts";

import { formatBytes, formatGiB } from "./DataFormat.ts";
import {
  clampRetentionDays,
  DataRetentionControl,
  FoldedCard,
  RETENTION_DRAFT_DAYS,
  RetentionInput,
} from "./DataUi.ts";
import { Button, Settings } from "../../ui/index.ts";
import { msg, plural, part } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import { I18n } from "../../i18n/I18n.ts";
import { localeOf, messagesFor } from "../../i18n/messages.ts";
import { AppClock, appClockMs } from "../../lib/appClock.ts";

/** apps/web's Last run summary: each count agrees with its own number. */
const lastRunSummary = (
  m: Messages,
  {
    removed,
    kept,
    failed,
  }: { readonly removed: number; readonly kept: number; readonly failed: number },
) =>
  failed > 0
    ? m(
        msg`${plural({ removed }, { one: part`${{ removed }} removed`, other: part`${{ removed }} removed` })}, ${plural({ kept }, { one: part`${{ kept }} kept`, other: part`${{ kept }} kept` })}, ${plural({ failed }, { one: part`${{ failed }} failed`, other: part`${{ failed }} failed` })}`,
      )
    : m(
        msg`${plural({ removed }, { one: part`${{ removed }} removed`, other: part`${{ removed }} removed` })}, ${plural({ kept }, { one: part`${{ kept }} kept`, other: part`${{ kept }} kept` })}`,
      );

const RetentionKey = Schema.Literals(["browserArtifactsAfterDays", "logsAfterDays"]);
type RetentionKey = typeof RetentionKey.Type;

export const DataStorageCleanupProps = Schema.Struct({
  settings: SettingsDataApi.DataServerSettings,
  environmentLabel: Schema.String,
  /** The environment the database notice is about; null before the server is known. */
  environmentId: Schema.NullOr(EnvironmentId),
});

// apps/web's DatabaseStorageNotice key: the environments whose reclaim notice was dismissed.
const dismissedDatabases = storedJson(
  "database-storage-notice-dismissed",
  Schema.Array(Schema.String),
);

export const DataStorageCleanupModel = Schema.Struct({
  report: SettingsDataApi.DataStorageReport,
  reportLoaded: Schema.Boolean,
  reportError: Schema.NullOr(Schema.String),
  database: SettingsDataApi.DataDatabaseStatus,
  /** Environments whose database notice was dismissed on this device. */
  dismissedDatabases: Schema.Array(Schema.String),
  running: Schema.Boolean,
  reclaiming: Schema.Boolean,
  lastRunOpen: Schema.Boolean,
  notice: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  drafts: Schema.Record(Schema.String, Schema.NullOr(Schema.Number)),
  retentionResets: Schema.Number,
});
export type DataStorageCleanupModel = typeof DataStorageCleanupModel.Type;

export const DataStorageCleanupMessage = UiSchema.TaggedEnum({
  ReceivedReport: { report: SettingsDataApi.DataStorageReport },
  FailedReport: { message: Schema.String },
  ReceivedDatabase: { database: SettingsDataApi.DataDatabaseStatus },
  ToggledRetention: { key: RetentionKey, enabled: Schema.Boolean },
  UpdatedRetention: { key: RetentionKey, value: Schema.NullOr(Schema.Number) },
  CommittedRetention: { key: RetentionKey, value: Schema.NullOr(Schema.Number) },
  LeftRetention: { key: RetentionKey },
  EscapedRetention: { key: RetentionKey },
  PressedDeleteNow: {},
  SucceededRunStorageCleanup: { report: StorageCleanupReport },
  FailedRunStorageCleanup: { message: Schema.String },
  ToggledLastRun: {},
  PressedReclaim: {},
  SucceededReclaimDatabaseSpace: {},
  FailedReclaimDatabaseSpace: { message: Schema.String },
  PressedDismissDatabase: {},
});
export type DataStorageCleanupMessage = typeof DataStorageCleanupMessage.Type;

export const DataStorageCleanupEvents = UiSchema.TaggedEnum({
  RequestedSettingsChange: { patch: SettingsDataApi.DataSettingsPatch },
});

class RunStorageCleanup extends Command.Service<RunStorageCleanup>()(
  "settingsData/RunStorageCleanup",
  { args: {}, success: DataStorageCleanupMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return () =>
        api.runStorageCleanup.pipe(
          Effect.match({
            onSuccess: (report) => DataStorageCleanupMessage.SucceededRunStorageCleanup({ report }),
            onFailure: (error) =>
              DataStorageCleanupMessage.FailedRunStorageCleanup({
                message: SettingsDataApi.dataErrorText(error),
              }),
          }),
        );
    }),
  );
}

class ReclaimDatabaseSpace extends Command.Service<ReclaimDatabaseSpace>()(
  "settingsData/ReclaimDatabaseSpace",
  { args: {}, success: DataStorageCleanupMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return () =>
        api.reclaimDatabaseSpace.pipe(
          Effect.match({
            onSuccess: () => DataStorageCleanupMessage.SucceededReclaimDatabaseSpace(),
            onFailure: (error) =>
              DataStorageCleanupMessage.FailedReclaimDatabaseSpace({
                message: SettingsDataApi.dataErrorText(error),
              }),
          }),
        );
    }),
  );
}

function hasCleanupRules(settings: SettingsDataApi.DataServerSettings): boolean {
  const cleanup = settings.storageCleanup;
  return (
    cleanup.worktreeOnDelete ||
    cleanup.worktreeOnMerge ||
    cleanup.worktreeUnchanged ||
    cleanup.worktreeAfterDays !== null ||
    cleanup.worktreeSettledAfterDays !== null ||
    cleanup.browserArtifactsAfterDays !== null ||
    cleanup.logsAfterDays !== null
  );
}

function entryName(entry: StorageCleanupReportEntry, resolve: Messages): string {
  if (entry.kind === "logs") return resolve(msg("Rotated logs"));
  if (entry.kind === "browser-artifacts") return resolve(msg("Browser artifacts"));
  const path = entry.threadId === null ? entry.path : entry.path?.split(/[\\/]/).findLast(Boolean);
  return path ?? resolve(msg("Worktrees"));
}

/** apps/web's CleanupThread: a cleaned-up worktree's thread, a link while its page can open. */
const cleanupThread = <M>(h: Html.H<M>, title: string, href: string | null) =>
  href === null
    ? h.span.children(title)
    : h.span.children(
        h.a
          .attr("href", href)
          .class("underline underline-offset-2 hover:text-foreground")
          .children(title),
      );

/** apps/web's CleanupResults: one row per cleaned or kept item of a run. */
const cleanupResults = <M>(
  h: Html.H<M>,
  m: Messages,
  report: StorageCleanupReport,
  environmentLabel: string,
  /** The thread page a row's name opens, or null where it has none. */
  threadHref: (threadId: ThreadId | null) => string | null,
) => {
  const label = (text: string) => h.span.children(text);
  const locale = localeOf(m);
  return [
    ...report.entries.map((entry, index) =>
      Settings.Row(h, {
        title: h.span.class("wrap-anywhere select-text").children(entryName(entry, m)),
        description: h.span
          .class("block space-y-2 wrap-anywhere select-text")
          .children(
            h.span
              .class("block", entry.outcome === "failed" ? "text-destructive" : "")
              .children(entry.reason),
            h.span
              .class(
                "grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 border-l border-border/60 pl-3",
              )
              .children(
                label(m(msg("Machine"))),
                h.span.class("text-foreground/80").children(environmentLabel),
                entry.projectPath ? label(m(msg("Project"))) : null,
                entry.projectPath
                  ? h.code.class("text-foreground/80").children(entry.projectPath)
                  : null,
                entry.path ? label(m(msg("Folder"))) : null,
                entry.path ? h.code.class("text-foreground/80").children(entry.path) : null,
                entry.threadTitle ? label(m(msg("Thread"))) : null,
                entry.threadTitle
                  ? cleanupThread(h, entry.threadTitle, threadHref(entry.threadId))
                  : null,
              ),
          ),
        control:
          entry.outcome === "removed" || (entry.outcome === "kept" && entry.bytes !== null)
            ? h.span
                .class("text-xs text-muted-foreground")
                .children(
                  [
                    entry.kind !== "worktree" && entry.files !== null
                      ? m(
                          msg`${plural({ count: entry.files }, { one: part`${{ formatted: entry.files.toLocaleString(locale) }} file`, other: part`${{ formatted: entry.files.toLocaleString(locale) }} files` })}`,
                        )
                      : null,
                    entry.bytes !== null ? formatBytes(entry.bytes) : null,
                  ]
                    .filter(Boolean)
                    .join(" · "),
                )
            : null,
      }).key(`${entry.path ?? entry.kind}:${entry.threadId ?? index}`),
    ),
    report.omittedCount > 0
      ? h.p
          .class("px-3 py-2.5 text-xs text-muted-foreground sm:px-4")
          .children(
            m(
              msg`${plural({ omitted: report.omittedCount }, { one: part`${{ environment: environmentLabel }}: ${{ count: report.omittedCount.toLocaleString(locale) }} more result.`, other: part`${{ environment: environmentLabel }}: ${{ count: report.omittedCount.toLocaleString(locale) }} more results.` })}`,
            ),
          )
      : null,
    report.entries.length === 0 && report.omittedCount === 0
      ? h.p
          .class("px-3 py-2.5 text-xs text-muted-foreground sm:px-4")
          .children(m(msg`${{ environment: environmentLabel }}: Nothing needed cleanup.`))
      : null,
  ];
};

function reportSummary(report: StorageCleanupReport, resolve: Messages, nowMs: number): string {
  const when = formatRelativeTimeLabel(report.finishedAt, resolve, nowMs);
  const bytes = formatBytes(report.bytesFreed);
  if (report.counts.failed > 0) {
    return resolve(
      msg`${plural({ count: report.counts.failed }, { one: part`Last run ${{ when }}. ${{ bytes }} recovered. ${{ count: report.counts.failed }} item couldn't be removed.`, other: part`Last run ${{ when }}. ${{ bytes }} recovered. ${{ count: report.counts.failed }} items couldn't be removed.` })}`,
    );
  }
  return resolve(msg`Last run ${{ when }}. ${{ bytes }} recovered.`);
}

export const DataStorageCleanup = Html.component({
  name: "DataStorageCleanup",
  props: DataStorageCleanupProps,
  model: DataStorageCleanupModel,
  message: DataStorageCleanupMessage,
  reads: { now: AppClock, i18n: I18n },
  events: DataStorageCleanupEvents,
  queries: {
    shell: {
      queryMany: LiveShells,
      args: ({ props }) =>
        props.environmentId === null ? [] : [{ environmentId: props.environmentId }],
      restore: false,
    },
  },
})
  .make({
    init: () => ({
      report: null,
      reportLoaded: false,
      reportError: null,
      database: null,
      dismissedDatabases: dismissedDatabases.readOr([]),
      running: false,
      reclaiming: false,
      lastRunOpen: false,
      notice: null,
      error: null,
      drafts: {},
      retentionResets: 0,
    }),
    update: {
      ReceivedReport: ($, { report }) =>
        $.evolve({ report, reportLoaded: true, reportError: null }),
      FailedReport: ($, { message }) =>
        $.evolve({ reportLoaded: true, reportError: messagesFor($.reads.i18n.locale)(message) }),
      ReceivedDatabase: ($, { database }) => $.evolve({ database }),
      ToggledRetention: ($, { key, enabled }) => {
        const { [key]: _dropped, ...drafts } = $.model.drafts;
        if (enabled) {
          return $.evolve({ drafts: { ...drafts, [key]: RETENTION_DRAFT_DAYS } }).run(
            HtmlCommand.focus(RetentionInput.at(key), () => Component.noop),
          );
        }
        const step = $.evolve({ drafts });
        return $.props.settings.storageCleanup[key] === null
          ? step
          : step.emit(
              DataStorageCleanupEvents.RequestedSettingsChange({
                patch: { storageCleanup: { [key]: null } },
              }),
            );
      },
      UpdatedRetention: ($, { key, value }) =>
        $.evolve({ drafts: (d) => ({ ...d, [key]: value }) }),
      LeftRetention: ($, { key }) => {
        const { [key]: _discarded, ...drafts } = $.model.drafts;
        return $.evolve({ drafts });
      },
      EscapedRetention: ($, { key }) => {
        const { [key]: _discarded, ...drafts } = $.model.drafts;
        return $.evolve({ drafts, retentionResets: (resets) => resets + 1 })
          .run(HtmlCommand.focus(RetentionInput.at(key), () => Component.noop))
          .run(HtmlCommand.select(RetentionInput.at(key), () => Component.noop));
      },
      CommittedRetention: ($, { key, value }) => {
        const { [key]: _committed, ...drafts } = $.model.drafts;
        const step = $.evolve({ drafts });
        return value === null
          ? step
          : step.emit(
              DataStorageCleanupEvents.RequestedSettingsChange({
                patch: { storageCleanup: { [key]: clampRetentionDays(value) } },
              }),
            );
      },
      PressedDeleteNow: ($) =>
        $.model.running
          ? $.model
          : $.evolve({ running: true, error: null, notice: null }).run(RunStorageCleanup.make({})),
      SucceededRunStorageCleanup: ($, { report }) => {
        const failure = report.entries.find((entry) => entry.outcome === "failed");
        return $.evolve({
          running: false,
          report,
          reportLoaded: true,
          error: failure
            ? messagesFor($.reads.i18n.locale)(
                msg`Cleanup failed on ${{ label: $.props.environmentLabel }}`,
              )
            : null,
        });
      },
      FailedRunStorageCleanup: ($, { message }) =>
        $.evolve({ running: false, error: messagesFor($.reads.i18n.locale)(message) }),
      ToggledLastRun: ($) => $.evolve({ lastRunOpen: (open) => !open }),
      PressedReclaim: ($) =>
        $.model.reclaiming
          ? $.model
          : $.evolve({ reclaiming: true, error: null }).run(ReclaimDatabaseSpace.make({})),
      SucceededReclaimDatabaseSpace: ($) => {
        const minutes = $.model.database ? databaseReclaimMinutes($.model.database) : 1;
        return $.evolve({
          notice: messagesFor($.reads.i18n.locale)(
            msg`T3 Code there restarts and is back in about ${{ minutes }} min.`,
          ),
        });
      },
      FailedReclaimDatabaseSpace: ($, { message }) =>
        $.evolve({ reclaiming: false, error: messagesFor($.reads.i18n.locale)(message) }),
      PressedDismissDatabase: ($) => {
        const environmentId = $.props.environmentId;
        if (environmentId === null || $.model.dismissedDatabases.includes(environmentId)) {
          return $.evolve({});
        }
        const next = [...$.model.dismissedDatabases, environmentId];
        return $.evolve({ dismissedDatabases: next }).run(dismissedDatabases.save(next));
      },
    },
    subscriptions: () => [
      Subscription.make(
        "storage-cleanup-report",
        Stream.unwrap(
          Effect.map(SettingsDataApi.SettingsDataApi, (api) =>
            api.storageCleanupReport.pipe(
              Stream.map((report) => DataStorageCleanupMessage.ReceivedReport({ report })),
              Stream.catch((error) =>
                Stream.make(
                  DataStorageCleanupMessage.FailedReport({
                    message: SettingsDataApi.dataErrorText(error),
                  }),
                ),
              ),
            ),
          ),
        ),
      ),
      Subscription.make(
        "database-storage",
        Stream.unwrap(
          Effect.map(SettingsDataApi.SettingsDataApi, (api) =>
            api.databaseStorage.pipe(
              Stream.map((database) => DataStorageCleanupMessage.ReceivedDatabase({ database })),
              Stream.catch(() => Stream.empty),
            ),
          ),
        ),
      ),
    ],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const cleanup = h.props.settings.storageCleanup;
      const hasRules = hasCleanupRules(h.props.settings);
      const report = model.report;
      const database = model.database;
      const showDatabase =
        database !== null &&
        !(
          h.props.environmentId !== null && model.dismissedDatabases.includes(h.props.environmentId)
        ) &&
        shouldRecommendDatabaseCompaction(database);
      // apps/web links only a thread whose page opens: an archived, tag-hidden or deleted one's
      // page only redirects home, and the live shell holds none of them.
      const environmentId = h.props.environmentId;
      const opens = new Set(
        h.queries.shell.flatMap(({ result }) =>
          AsyncResult.isSuccess(result)
            ? [...result.value.threads, ...(result.value.unlistedThreads ?? [])].map(
                (thread) => thread.id,
              )
            : [],
        ),
      );
      const threadHref = (threadId: ThreadId | null) =>
        environmentId === null || threadId === null || !opens.has(threadId)
          ? null
          : AppRoute.print(threadRoute({ environmentId, threadId }));
      const retention = (key: RetentionKey, title: string, description: string) =>
        Settings.Row(h, {
          title,
          description,
          control: DataRetentionControl(h, {
            m,
            key,
            label: title,
            value: cleanup[key],
            draft: model.drafts[key],
            resets: model.retentionResets,
            onToggle: (enabled) => DataStorageCleanupMessage.ToggledRetention({ key, enabled }),
            onUpdate: (value) => DataStorageCleanupMessage.UpdatedRetention({ key, value }),
            onCommit: (value) => DataStorageCleanupMessage.CommittedRetention({ key, value }),
            onLeave: () => DataStorageCleanupMessage.LeftRetention({ key }),
            onEscape: () => DataStorageCleanupMessage.EscapedRetention({ key }),
          }),
        });

      const cleanupSection = Settings.Section(h, {
        title: m(msg("Cleanup")),
        id: "storage-cleanup",
        children: [
          Settings.Row(h, {
            id: "storage-delete-now",
            title: m(msg("Delete now")),
            description: !hasRules
              ? m(msg("Turn on a cleanup rule to use this."))
              : report !== null
                ? reportSummary(report, m, appClockMs(h.reads.now))
                : model.reportError
                  ? m(msg("Could not load the last run."))
                  : model.reportLoaded
                    ? m(msg("Cleanup hasn't run yet."))
                    : m(msg("Loading last run…")),
            status: model.error
              ? h.span
                  .attr("role", "alert")
                  .class("text-destructive-foreground")
                  .children(model.error)
              : null,
            control: Button(h, {
              variant: "outline",
              size: "sm",
              disabled: model.running || !hasRules,
              onPress: DataStorageCleanupMessage.PressedDeleteNow(),
            }).children(model.running ? m(msg("Deleting…")) : m(msg("Delete now"))),
          }),
        ],
      });

      return h.div.class("flex flex-col gap-8").children(
        Settings.Section(h, {
          title: m(msg("Artifacts and logs")),
          id: "storage-artifacts",
          children: [
            retention(
              "browserArtifactsAfterDays",
              m(msg("Delete old browser artifacts")),
              m(
                msg(
                  "Delete saved browser captures after this many days. Older capture links will no longer open.",
                ),
              ),
            ),
            retention(
              "logsAfterDays",
              m(msg("Delete old rotated logs")),
              m(
                msg(
                  "Delete inactive rotated log files after this many days. Current logs are kept.",
                ),
              ),
            ),
          ],
        }),
        report === null
          ? cleanupSection
          : h.div.class("space-y-1.5").children(
              cleanupSection,
              FoldedCard(h, {
                id: "storage-cleanup-last-run",
                title: m(msg("Last run")),
                summary: lastRunSummary(m, report.counts),
                open: model.lastRunOpen,
                onToggle: DataStorageCleanupMessage.ToggledLastRun(),
                children: cleanupResults(h, m, report, h.props.environmentLabel, threadHref),
              }),
            ),
        showDatabase && database
          ? Settings.Section(h, {
              title: m(msg("Database")),
              id: "storage-database",
              children: [
                Settings.Row(h, {
                  title: m(
                    msg`${{ amount: formatGiB(database.reclaimableBytes) }} on ${{ environment: h.props.environmentLabel }}`,
                  ),
                  description:
                    database.canReclaim === true
                      ? database.reclaimFailure === undefined
                        ? m(
                            msg`Restarts T3 Code there. It will be offline for about ${{ minutes: databaseReclaimMinutes(database) }} min.`,
                          )
                        : m(msg`The last attempt failed: ${{ reason: database.reclaimFailure }}`)
                      : m(
                          msg(
                            "These databases still hold space freed by history cleanup. Run the command on each machine to reclaim it. It restarts the background service. Quit the desktop app first if it hosts the environment.",
                          ),
                        ),
                  status:
                    database.canReclaim === true
                      ? model.notice
                      : h.code.class("break-all select-text").children(database.compactCommand),
                  control: [
                    Button(h, {
                      variant: "outline",
                      size: "compact",
                      onPress: DataStorageCleanupMessage.PressedDismissDatabase(),
                    }).children(m(msg("Dismiss"))),
                    database.canReclaim === true
                      ? Button(h, {
                          variant: "outline",
                          size: "compact",
                          disabled: model.reclaiming,
                          onPress: DataStorageCleanupMessage.PressedReclaim(),
                        }).children(model.reclaiming ? m(msg("Restarting…")) : m(msg("Reclaim")))
                      : null,
                  ],
                }),
              ],
            })
          : null,
      );
    },
  })
  .pipe(Component.provide(RunStorageCleanup.layer), Component.provide(ReclaimDatabaseSpace.layer));
