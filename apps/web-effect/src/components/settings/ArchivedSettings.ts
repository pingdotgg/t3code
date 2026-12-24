import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { foldSearchText } from "@t3tools/shared/path";
import { textDirection } from "@t3tools/shared/textDirection";
import { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Query from "effect/ui/Query";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ProjectIconOverride } from "@t3tools/contracts/project";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import { Archive, ArchiveX, CheckCheck, Search, Trash2, X } from "lucide";
import {
  foldSearchQuery,
  projectSearchPathTerm,
  scoreThreadSearch,
} from "@t3tools/shared/paletteSearch";

import { I18n } from "../../i18n/I18n.ts";
import { sameThreadRef, threadRefOf } from "../../model.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { isElectron } from "../../lib/desktop.ts";
import { nativeMenu, ShowNativeMenu } from "../desktop/menus/nativeMenu.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import * as SettingsDataApi from "../../services/SettingsDataApi.ts";
import {
  Alert,
  Button,
  ConfirmDialog,
  InputGroup,
  LucideIcon,
  Menu,
  PageEmptyState,
  PageEmptyTile,
  PageEmptyTiles,
  Settings,
  Spinner,
  Toast,
  VirtualList,
} from "../../ui/index.ts";
import { Icons } from "../Icons.ts";

import * as ProjectFavicons from "../../services/ProjectFavicons.ts";
import { projectFavicon } from "./DataProjectFavicon.ts";
import { GetArchiveSnapshot } from "../../queries/settings/GetArchiveSnapshot.ts";
import { LiveShells } from "../../queries/LiveShells.ts";
import {
  ArchiveSnapshotArgs,
  archiveSnapshotArgs,
  cachedArchiveSnapshot,
} from "./dataServerSettings.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";
import { makeWorktreeCleanup, worktreeQuestion } from "../app/appCommands.ts";
import { AppClock, appClockMs } from "../../lib/appClock.ts";

const ThreadAction = Schema.Literals(["unarchive", "delete"]);
type ThreadAction = typeof ThreadAction.Type;

const ARCHIVE_ACTIONS = [
  {
    action: "unarchive",
    label: msg("Unarchive"),
    threadLabel: ({ title }: { readonly title: string }) => msg`Unarchive ${{ title }}`,
    icon: ArchiveX,
  },
  {
    action: "delete",
    label: msg({ context: "verb, deletes a thread" })`Delete`,
    threadLabel: ({ title }: { readonly title: string }) => msg`Delete ${{ title }}`,
    icon: Trash2,
  },
] as const;

const isThreadAction = (value: string): value is ThreadAction =>
  value === "unarchive" || value === "delete";

/** apps/web's archived delete: the worktree only the thread used, which the user may delete too. */
const ArchivedWorktree = Schema.Struct({
  path: Schema.String,
  projectCwd: Schema.String,
  removedByServer: Schema.Boolean,
  removedThreadIds: Schema.Array(ThreadId),
  archived: Schema.optional(Schema.Boolean),
});

const CleanupFailure = Schema.Struct({ title: Schema.String, description: Schema.String });

export const ArchivedSettingsModel = Schema.Struct({
  archive: Schema.NullOr(SettingsDataApi.DataArchiveSnapshot),
  error: Schema.NullOr(Schema.String),
  /** The `threadKey`s of threads with an action in flight. */
  pending: Schema.Array(Schema.String),
  confirmDelete: Schema.Boolean,
  favicons: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  rowMenu: Schema.NullOr(
    Schema.Struct({ thread: ScopedThreadRef, x: Schema.Number, y: Schema.Number }),
  ),
  search: Schema.String,
  /**
   * The thread whose delete is waiting on the confirm dialog: first the delete itself, then, with
   * `worktree`, whether its worktree goes too.
   */
  confirming: ConfirmDialog.State(
    Schema.Struct({ thread: ScopedThreadRef, worktree: Schema.NullOr(ArchivedWorktree) }),
  ),
});
export type ArchivedSettingsModel = typeof ArchivedSettingsModel.Type;

export const ArchivedSettingsMessage = UiSchema.TaggedEnum({
  SucceededFetchArchive: { archive: SettingsDataApi.DataArchiveSnapshot },
  FailedFetchArchive: { message: Schema.String },
  CompletedFetchFavicons: { favicons: Schema.Record(Schema.String, Schema.NullOr(Schema.String)) },
  ReceivedConfirmThreadDelete: { confirm: Schema.Boolean },
  PressedThreadAction: { thread: ScopedThreadRef, action: ThreadAction },
  OpenedRowMenu: { thread: ScopedThreadRef, x: Schema.Number, y: Schema.Number },
  DismissedRowMenu: {},
  PickedRowMenuItem: { value: Schema.String },
  SucceededRunArchivedThreadAction: {
    thread: ScopedThreadRef,
    cleanupFailure: Schema.optional(CleanupFailure),
  },
  CheckedArchivedWorktree: { thread: ScopedThreadRef, worktree: Schema.NullOr(ArchivedWorktree) },
  FailedRunArchivedThreadAction: {
    thread: ScopedThreadRef,
    action: ThreadAction,
    message: Schema.String,
  },
  PressedConfirmDelete: {},
  CancelledDelete: {},
  UpdatedSearch: { value: Schema.String },
  ClearedSearch: {},
});
export type ArchivedSettingsMessage = typeof ArchivedSettingsMessage.Type;

export class FetchArchive extends Command.Service<FetchArchive>()("settingsData/FetchArchive", {
  args: ArchiveSnapshotArgs,
  success: ArchivedSettingsMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const context = yield* Effect.context<GetArchiveSnapshot | Query.Cache>();
      return (args) =>
        cachedArchiveSnapshot(args).pipe(
          Effect.match({
            onSuccess: (archive) => ArchivedSettingsMessage.SucceededFetchArchive({ archive }),
            onFailure: (error) =>
              ArchivedSettingsMessage.FailedFetchArchive({
                message: SettingsDataApi.dataErrorText(error),
              }),
          }),
          Effect.provideContext(context),
        );
    }),
  );
}

class FetchFavicons extends Command.Service<FetchFavicons>()("settingsData/FetchArchiveFavicons", {
  args: { targets: Schema.Array(ProjectFavicons.FaviconTarget) },
  success: ArchivedSettingsMessage,
  stream: true,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ProjectFavicons.ProjectFavicons,
      (favicons) =>
        ({ targets }) =>
          favicons
            .stream(targets)
            .pipe(
              Stream.map((favicons) =>
                ArchivedSettingsMessage.CompletedFetchFavicons({ favicons }),
              ),
            ),
    ),
  );
}

export class RunArchivedThreadAction extends Command.Service<RunArchivedThreadAction>()(
  "settingsData/RunArchivedThreadAction",
  {
    args: {
      thread: ScopedThreadRef,
      action: ThreadAction,
      /** The worktree the user chose to delete with the thread. */
      worktree: Schema.optional(ArchivedWorktree),
      locale: Schema.optional(Schema.String),
    },
    success: ArchivedSettingsMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      const cleanup = yield* makeWorktreeCleanup;
      return ({ thread, action, worktree, locale }) =>
        (action === "unarchive" ? api.unarchiveThread(thread) : api.deleteThread(thread)).pipe(
          Effect.matchEffect({
            onSuccess: () =>
              (worktree === undefined
                ? Effect.succeed(null)
                : cleanup.remove(thread, worktree, messagesFor(locale))
              ).pipe(
                Effect.map((cleanupFailure) =>
                  ArchivedSettingsMessage.SucceededRunArchivedThreadAction({
                    thread,
                    ...(cleanupFailure === null ? {} : { cleanupFailure }),
                  }),
                ),
              ),
            onFailure: (error) =>
              Effect.succeed(
                ArchivedSettingsMessage.FailedRunArchivedThreadAction({
                  thread,
                  action,
                  message: SettingsDataApi.dataErrorText(error),
                }),
              ),
          }),
        );
    }),
  );
}

/** Finds the worktree only the archived thread uses, which the user may delete with it. */
export class CheckArchivedWorktree extends Command.Service<CheckArchivedWorktree>()(
  "settingsData/CheckArchivedWorktree",
  { args: { thread: ScopedThreadRef }, success: ArchivedSettingsMessage },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      makeWorktreeCleanup,
      (cleanup) =>
        ({ thread }) =>
          cleanup.find(thread, []).pipe(
            Effect.flatMap((worktree) => cleanup.offered(thread.environmentId, worktree)),
            Effect.map((worktree) =>
              ArchivedSettingsMessage.CheckedArchivedWorktree({ thread, worktree }),
            ),
          ),
    ),
  );
}

interface ArchivedGroup {
  readonly key: string;
  readonly title: string;
  readonly projectIcon: ProjectIconOverride | null;
  /** The project's folder, as the palette searches it. */
  readonly searchPath: string;
  readonly threads: ReadonlyArray<SettingsDataApi.ArchivedThreadRow>;
}

/**
 * The archive's threads by project, leaving out those a shell lists live again: unarchiving
 * elsewhere does not refetch an open archive, as in apps/web.
 */
export function groupArchive(
  archive: SettingsDataApi.DataArchiveSnapshot,
  live: ReadonlySet<string>,
): ReadonlyArray<ArchivedGroup> {
  const byProject = new Map<string, Array<SettingsDataApi.ArchivedThreadRow>>();
  for (const thread of archive.threads) {
    if (live.has(threadKey(threadRefOf(thread)))) continue;
    const rows = byProject.get(thread.projectId);
    if (rows) rows.push(thread);
    else byProject.set(thread.projectId, [thread]);
  }
  return archive.projects.flatMap((project) => {
    const threads = byProject.get(project.id);
    if (!threads) return [];
    return [
      {
        key: project.id,
        title: project.title,
        projectIcon: project.projectIcon,
        searchPath: projectSearchPathTerm(project.workspaceRoot),
        threads: threads.toSorted(
          (left, right) =>
            right.archivedAt.localeCompare(left.archivedAt) || right.id.localeCompare(left.id),
        ),
      },
    ];
  });
}

/**
 * apps/web's archived thread search: a group whose project matches keeps every thread; otherwise
 * threads match as the thread search ranks them, trying typos only without a strong match, in
 * archive order. One environment's archive never matches its hidden environment name.
 */
export function searchArchive(
  groups: ReadonlyArray<ArchivedGroup>,
  search: string,
): ReadonlyArray<ArchivedGroup> {
  const query = foldSearchText(search.trim());
  if (query.length === 0) return groups;
  const folded = foldSearchQuery(search);
  const matches = (text: string) => foldSearchText(text).includes(query);
  return groups.flatMap((group) => {
    if (matches(group.title) || matches(group.searchPath)) return [group];
    let threads: Array<SettingsDataApi.ArchivedThreadRow> = [];
    for (const typos of [false, true]) {
      let strong = false;
      threads = [];
      for (const thread of group.threads) {
        if (!folded) continue;
        const match = scoreThreadSearch(
          folded,
          { id: thread.id, title: thread.title, projectTitle: group.title, activityAt: null },
          0,
          { typos, picks: false },
        );
        if (match?.strong) strong = true;
        if (match) threads.push(thread);
      }
      if (strong || !folded) break;
    }
    return threads.length === 0 ? [] : [{ ...group, threads }];
  });
}

const SearchInput = Html.ref("ArchivedThreadsSearch", "input");

const ESTIMATED_ROW_PX = 67;

const startAction = (
  model: ArchivedSettingsModel,
  locale: string | undefined,
  thread: ScopedThreadRef,
  action: ThreadAction,
) => {
  const key = threadKey(thread);
  if (model.pending.includes(key)) return null;
  const m = messagesFor(locale);
  const row = model.archive?.threads.find((candidate) =>
    sameThreadRef(threadRefOf(candidate), thread),
  );
  if (row === undefined) return null;
  const title = row.title;
  const pending = { ...model, error: null, pending: [...model.pending, key] };
  if (action === "delete" && model.confirmDelete) {
    const question = {
      title: title ? m(msg`Delete thread "${{ title }}"?`) : m(msg('Delete thread "this thread"?')),
      description: m(msg("This permanently clears conversation history for this thread.")),
      destructive: true,
    };
    return {
      model: { ...pending, confirming: ConfirmDialog.opened(question, { thread, worktree: null }) },
      command: null,
    };
  }
  return {
    model: pending,
    command:
      action === "delete"
        ? CheckArchivedWorktree.make({ thread })
        : RunArchivedThreadAction.make({ thread, action }),
  };
};

export const ArchivedSettings = Html.component({
  name: "ArchivedSettings",
  props: SettingsSectionProps,
  model: ArchivedSettingsModel,
  message: ArchivedSettingsMessage,
  reads: { now: AppClock, i18n: I18n },
  // A confirm that was open when the page left history doesn't come back with it.
  restore: (model) => {
    const asked =
      model.confirming?.open === true ? threadKey(model.confirming.subject.thread) : null;
    return {
      ...model,
      confirming: null,
      pending: asked === null ? model.pending : model.pending.filter((key) => key !== asked),
    };
  },
  queries: {
    shells: {
      queryMany: LiveShells,
      args: ({ model }) =>
        [...new Set(model.archive?.threads.map((thread) => thread.environmentId))].map(
          (environmentId) => ({ environmentId }),
        ),
      restore: false,
    },
  },
})
  .make({
    init: ($) =>
      $.set({
        archive: null,
        error: null,
        pending: [],
        confirmDelete: true,
        favicons: {},
        rowMenu: null,
        search: "",
        confirming: null,
      }).run(FetchArchive.make(archiveSnapshotArgs($.props, false))),
    update: {
      SucceededFetchArchive: ($, { archive }) => {
        const step = $.evolve({ archive, error: null });
        const targets = archive.projects
          .filter((project) => project.projectIcon === null && !(project.id in $.model.favicons))
          .map((project) => ({
            id: project.id,
            environmentId: project.environmentId,
            cwd: project.workspaceRoot,
            faviconPath: project.faviconPath,
          }));
        return targets.length === 0 ? step : step.run(FetchFavicons.make({ targets }));
      },
      CompletedFetchFavicons: ($, { favicons }) =>
        $.evolve({ favicons: (current) => ({ ...current, ...favicons }) }),
      FailedFetchArchive: ($, { message }) =>
        $.evolve({ error: messagesFor($.reads.i18n.locale)(message) }),
      ReceivedConfirmThreadDelete: ($, { confirm }) => $.evolve({ confirmDelete: confirm }),
      PressedThreadAction: ($, { thread, action }) => {
        const started = startAction($.model, $.reads.i18n.locale, thread, action);
        if (started === null) return $.model;
        const step = $.set(started.model);
        return started.command === null ? step : step.run(started.command);
      },
      OpenedRowMenu: ($, rowMenu) =>
        $.model.pending.includes(threadKey(rowMenu.thread))
          ? $.model
          : $.evolve({ rowMenu: { thread: rowMenu.thread, x: rowMenu.x, y: rowMenu.y } }).run(
              ...nativeMenu(
                ARCHIVE_ACTIONS.map(({ action, label }) => ({
                  id: action,
                  label: messagesFor($.reads.i18n.locale)(label),
                  destructive: action === "delete",
                })),
                rowMenu,
                (value): ArchivedSettingsMessage =>
                  value === null
                    ? ArchivedSettingsMessage.DismissedRowMenu()
                    : ArchivedSettingsMessage.PickedRowMenuItem({ value }),
              ),
            ),
      DismissedRowMenu: ($) => $.evolve({ rowMenu: null }),
      PickedRowMenuItem: ($, { value }) => {
        const menu = $.model.rowMenu;
        const closed = { ...$.model, rowMenu: null };
        const started =
          menu === null || !isThreadAction(value)
            ? null
            : startAction(closed, $.reads.i18n.locale, menu.thread, value);
        if (started === null) return $.set(closed);
        const step = $.set(started.model);
        return started.command === null ? step : step.run(started.command);
      },
      CheckedArchivedWorktree: ($, { thread, worktree }) =>
        worktree === null
          ? $.run(RunArchivedThreadAction.make({ thread, action: "delete" }))
          : $.evolve({
              confirming: ConfirmDialog.opened(
                worktreeQuestion(worktree, messagesFor($.reads.i18n.locale)),
                { thread, worktree },
              ),
            }),
      SucceededRunArchivedThreadAction: ($, { thread, cleanupFailure }) => {
        const step = $.evolve({
          pending: (pending) => pending.filter((key) => key !== threadKey(thread)),
          archive: (archive) =>
            archive === null
              ? null
              : {
                  ...archive,
                  threads: archive.threads.filter(
                    (row) => !sameThreadRef(threadRefOf(row), thread),
                  ),
                },
        }).run(FetchArchive.make(archiveSnapshotArgs($.props, true)));
        return cleanupFailure === undefined
          ? step
          : step.send(
              Toast.Owner,
              Toast.add({
                id: `worktree-cleanup:${thread.environmentId}:${thread.threadId}`,
                variant: "error",
                ...cleanupFailure,
              }),
            );
      },
      // apps/web reports a failed unarchive or delete as an error toast, not on the page.
      FailedRunArchivedThreadAction: ($, { thread, action, message }) => {
        const m = messagesFor($.reads.i18n.locale);
        return $.evolve({
          pending: (pending) => pending.filter((key) => key !== threadKey(thread)),
        }).send(
          Toast.Owner,
          Toast.add({
            id: `archived-thread-action-${thread.environmentId}:${thread.threadId}`,
            variant: "error",
            title:
              action === "unarchive"
                ? m(msg("Failed to unarchive thread"))
                : m(msg("Failed to delete thread")),
            description: m(message),
          }),
        );
      },
      UpdatedSearch: ($, { value }) => $.evolve({ search: value }),
      ClearedSearch: ($) =>
        $.evolve({ search: "" }).run(HtmlCommand.focus(SearchInput, () => Component.noop)),
      PressedConfirmDelete: ($) => {
        const confirming = $.model.confirming;
        if (confirming === null || !confirming.open) return $.model;
        const { thread, worktree } = confirming.subject;
        return $.evolve({ confirming: ConfirmDialog.closed }).run(
          worktree === null
            ? CheckArchivedWorktree.make({ thread })
            : RunArchivedThreadAction.make({
                thread,
                action: "delete",
                worktree,
                locale: $.reads.i18n.locale,
              }),
        );
      },
      // Keeping the worktree still deletes the thread, as apps/web's second question.
      CancelledDelete: ($) => {
        const confirming = $.model.confirming;
        if (confirming === null || !confirming.open) return $.model;
        const { thread, worktree } = confirming.subject;
        return worktree === null
          ? $.evolve({
              confirming: ConfirmDialog.closed,
              pending: (pending) => pending.filter((key) => key !== threadKey(thread)),
            })
          : $.evolve({ confirming: ConfirmDialog.closed }).run(
              RunArchivedThreadAction.make({ thread, action: "delete" }),
            );
      },
    },
    subscriptions: () => [
      Subscription.make(
        "confirm-thread-delete",
        Stream.unwrap(
          Effect.map(SettingsCoreApi.SettingsCoreApi, (core) =>
            core.clientSettings.pipe(
              Stream.map((settings) =>
                ArchivedSettingsMessage.ReceivedConfirmThreadDelete({
                  confirm: settings.confirmThreadDelete,
                }),
              ),
            ),
          ),
        ),
      ),
    ],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const now = appClockMs(h.reads.now);
      const archive = model.archive;
      const live = new Set(
        h.queries.shells.flatMap(({ result }) =>
          AsyncResult.isSuccess(result)
            ? [...result.value.threads, ...(result.value.unlistedThreads ?? [])].map((thread) =>
                threadKey(threadRefOf(thread)),
              )
            : [],
        ),
      );
      const allGroups = archive ? groupArchive(archive, live) : [];
      const groups = searchArchive(allGroups, model.search);
      const relative = (iso: string) => formatRelativeTimeLabel(iso, m, now);

      const row = (thread: SettingsDataApi.ArchivedThreadRow) => {
        const ref = threadRefOf(thread);
        const busy = model.pending.includes(threadKey(ref));
        return Settings.Row(h, {
          title: h.span.attr("dir", textDirection(thread.title)).children(thread.title),
          description: m(
            msg`Archived ${{ archived: relative(thread.archivedAt) }} · Created ${{ created: relative(thread.createdAt) }}`,
          ),
          control: h.div.class("flex shrink-0 items-center gap-2").children(
            ARCHIVE_ACTIONS.map(({ action, label, threadLabel, icon }) =>
              Button(h, {
                variant: action === "delete" ? "destructive-outline" : "outline",
                size: "icon-sm",
                disabled: busy,
                onPress: ArchivedSettingsMessage.PressedThreadAction({ thread: ref, action }),
              })
                .key(action)
                .attr("aria-label", m(threadLabel({ title: thread.title ?? "" })))
                .attr("title", m(label))
                .children(LucideIcon(h, icon, { size: 14 })),
            ),
          ),
        }).on(
          "contextmenu",
          ({ x, y }) => ArchivedSettingsMessage.OpenedRowMenu({ thread: ref, x, y }),
          { preventDefault: true },
        );
      };

      // Thousands of archived threads would mount at once, so each project's rows render only
      // near the visible part of the settings scroller.
      const rows = (group: ArchivedGroup) =>
        VirtualList.Root(h, {
          key: `rows:${group.key}`,
          props: {
            keys: group.threads.map((thread) => thread.id),
            itemSize: ESTIMATED_ROW_PX,
            initialCount: 12,
            overscan: 6,
            scrollContainer: "nearest",
          },
          view: (list) =>
            VirtualList.List(h, list)
              .class("*:not-first:border-t *:not-first:border-border/50")
              .children(
                list.items.map((index) => {
                  const thread = group.threads[index]!;
                  return VirtualList.Item(h, list, { index, key: thread.id }).children(row(thread));
                }),
              ),
        });

      const empty = allGroups.length === 0 && archive !== null && model.error === null;
      const searchBox = InputGroup.Root(h)
        .attr("id", "archive")
        .children(
          InputGroup.Addon(h).children(LucideIcon(h, Search, { size: 16 })),
          // Native search inputs clear on Escape even during IME composition.
          InputGroup.Input(h, {
            value: model.search,
            onUpdate: (value) => ArchivedSettingsMessage.UpdatedSearch({ value }),
          })
            .ref(SearchInput)
            .attr("type", "text")
            .attr("role", "searchbox")
            .attr("enterkeyhint", "search")
            .attr("spellcheck", "false")
            .attr("autocomplete", "off")
            .attr("aria-label", m(msg("Search archived threads")))
            .attr("placeholder", m(msg("Search archived threads")))
            .on(
              "keydown",
              ({ key, composing, alt, ctrl, meta, shift }) =>
                key === "Escape" &&
                !composing &&
                !alt &&
                !ctrl &&
                !meta &&
                !shift &&
                model.search.length > 0
                  ? ArchivedSettingsMessage.ClearedSearch()
                  : undefined,
              { preventDefault: true },
            ),
          model.search.length > 0
            ? InputGroup.Addon(h, { align: "end" }).children(
                Button(h, {
                  variant: "ghost-muted",
                  size: "icon-micro",
                  onPress: ArchivedSettingsMessage.ClearedSearch(),
                })
                  .attr("aria-label", m(msg("Clear search")))
                  .children(LucideIcon(h, X, { size: 12 })),
              )
            : null,
        );
      return Settings.Page(h)
        .class(empty ? "min-h-full" : "")
        .children(
          model.error && archive !== null
            ? Alert(h, { variant: "error" }).children(model.error)
            : null,
          empty
            ? Settings.Section(h, {
                title: m(msg("Archived threads")),
                id: "archive",
                hideTitle: true,
                plain: true,
                children: [
                  PageEmptyState(h, {
                    icon: LucideIcon(h, Archive, { size: 18 }),
                    title: m(msg("No archived threads")),
                    description: m(
                      msg("Threads you archive stay here and can be restored at any time."),
                    ),
                    children: [
                      PageEmptyTiles(h, [
                        PageEmptyTile(h, {
                          icon: LucideIcon(h, Archive, { size: 14 }),
                          title: m(msg("Archive a thread")),
                          description: m(msg("From its menu in the sidebar.")),
                        }),
                        PageEmptyTile(h, {
                          icon: LucideIcon(h, CheckCheck, { size: 14 }),
                          title: m(msg("Settled threads")),
                          description: m(msg("Cleared from Settled.")),
                        }),
                      ]),
                    ],
                  }),
                ],
              }).class("flex flex-1 flex-col justify-center pt-20")
            : allGroups.length === 0
              ? Settings.Section(h, {
                  title: m(msg("Archived threads")),
                  ...(archive === null && model.error === null ? {} : { id: "archive" }),
                  children: [
                    Settings.Row(h, {
                      title: h.span
                        .class("inline-flex items-center gap-2")
                        .children(
                          archive === null && model.error === null
                            ? Spinner(h, { resolve: m, tone: "muted" })
                            : h.span.class("text-muted-foreground").children(Icons.archive(h, 14)),
                          archive === null && model.error === null
                            ? m(msg("Loading archived threads"))
                            : m(msg("Could not load archived threads")),
                        ),
                      description:
                        archive === null && model.error === null
                          ? m(msg("Checking connected environments."))
                          : model.error,
                    }),
                  ],
                })
              : [
                  searchBox,
                  ...(groups.length === 0
                    ? [
                        h.div.attr("role", "status").children(
                          PageEmptyState(h, {
                            icon: LucideIcon(h, Search, { size: 18 }),
                            title: m(msg("No matching archived threads")),
                            description: m(msg("Try another title, project, or environment.")),
                          }).class("py-12"),
                        ),
                      ]
                    : groups.map((group) =>
                        h.div.key(group.key).children(
                          Settings.Section(h, {
                            title: group.title,
                            icon: projectFavicon(
                              h,
                              { id: group.key, title: group.title, projectIcon: group.projectIcon },
                              model.favicons,
                              16,
                            ),
                            children: [rows(group)],
                          }),
                        ),
                      )),
                ],
          model.rowMenu !== null && !isElectron
            ? Menu.Root(h, {
                key: `row-menu:${threadKey(model.rowMenu.thread)}`,
                props: {
                  open: true,
                  items: ARCHIVE_ACTIONS.map(({ action, label }) => ({
                    value: action,
                    label: m(label),
                  })),
                  anchor: { x: model.rowMenu.x, y: model.rowMenu.y, width: 0, height: 0 },
                  side: "bottom",
                  align: "start",
                },
                onEmit: Menu.events(h, {
                  onClose: () => ArchivedSettingsMessage.DismissedRowMenu(),
                  onPick: (value) => ArchivedSettingsMessage.PickedRowMenuItem({ value }),
                }),
                view: (menu) =>
                  Menu.Popup(h, menu).children(
                    ARCHIVE_ACTIONS.map(({ action, label }) =>
                      Menu.Item(h, menu, {
                        value: action,
                        variant: action === "delete" ? "destructive" : "default",
                      }).children(m(label)),
                    ),
                  ),
              })
            : null,
          ConfirmDialog.Root(h, {
            m,
            state: model.confirming,
            onConfirm: ArchivedSettingsMessage.PressedConfirmDelete(),
            onCancel: ArchivedSettingsMessage.CancelledDelete(),
          }),
        );
    },
  })
  .pipe(
    Component.provide(FetchArchive.layer),
    Component.provide(GetArchiveSnapshot.layer),
    Component.provide(FetchFavicons.layer),
    Component.provide([RunArchivedThreadAction.layer, CheckArchivedWorktree.layer]),
    Component.provide(ShowNativeMenu.layer),
  );
