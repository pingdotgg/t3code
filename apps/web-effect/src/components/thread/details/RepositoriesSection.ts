import { textDirection } from "@t3tools/shared/textDirection";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import {
  addableTaskFolderRepositories,
  pinnableThreadRepositories,
  THREAD_REPOSITORY_SECTIONS_VISIBLE,
  threadRepositorySections,
  type ThreadRepositorySections,
} from "@t3tools/client-runtime/state/thread-repositories";
import { EditorId } from "@t3tools/contracts/editor";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { TaskFolder, type WorkspaceFolder } from "@t3tools/contracts/workspaceFolders";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { FolderGit, Plus } from "lucide";

import {
  detailsActionCause,
  type DetailsActionError,
  ThreadRepository,
} from "../../../domain/thread/detailsData.ts";
import { I18n } from "../../../i18n/I18n.ts";
import { messagesFor } from "../../../i18n/messages.ts";
import { GetTaskFolder } from "../../../queries/GetTaskFolder.ts";
import { ListProjectFolders } from "../../../queries/ListProjectFolders.ts";
import { LiveShells } from "../../../queries/LiveShells.ts";
import * as ThreadApi from "../../../services/ThreadApi.ts";
import { Menu, PlainButton } from "../../../ui/index.ts";
import { icon, LABEL, ROW, TONE_MUTED } from "../detailsStyles.ts";
import { pinRepository, pinsOf, RepositoryPins, unpinRepository } from "./repositoryPins.ts";
import { RepositoryRow } from "./RepositoryRow.ts";

// apps/web ThreadRepositorySections: Git state and actions for the tracked repositories a thread
// changed or the user added, or for the worktrees in its task folder. Folded sections are not
// rendered, so they hold no status subscription.

const SectionsProps = Schema.Struct({
  environmentId: EnvironmentId,
  /** Null for a new-thread draft. */
  threadId: Schema.NullOr(ThreadId),
  /** The thread's project; a draft's is found from its folder. */
  projectId: Schema.NullOr(ProjectId),
  /** The thread's own folder, which has its own Git controls. */
  threadCwd: Schema.String,
  worktreePath: Schema.NullOr(Schema.String),
  /** The thread's task folder: its repositories are then the only ones listed. */
  taskFolder: Schema.NullOr(TaskFolder),
  changed: Schema.Array(ThreadRepository),
  /** Says so when no repository is listed, instead of leaving the section blank. */
  explainsEmpty: Schema.Boolean,
  showActions: Schema.Boolean,
  /** Each repository's Changes row, which opens its diff. */
  showChanges: Schema.Boolean,
  /** apps/web's workspace mutation id: a move reads the Changes totals again. */
  workspaceRevision: Schema.NullOr(Schema.String),
  /** The editor picked last in the card; a changed file opens in it as from the card's own dialog. */
  editor: Schema.NullOr(EditorId),
});

const OpenChangesFields = {
  repositoryPath: Schema.String,
  scope: Schema.Literals(["branch", "unstaged"]),
};

export const RepositoriesSectionEvents = UiSchema.TaggedEnum({
  FailedAction: { message: Schema.String },
  RequestedOpenChanges: OpenChangesFields,
});

const SectionsMessage = UiSchema.TaggedEnum({
  FailedAction: { message: Schema.String },
  RequestedOpenChanges: OpenChangesFields,
});

export const ListMessage = UiSchema.TaggedEnum({
  ToggledSection: { key: Schema.String },
  RemovedSection: { key: Schema.String },
  ToggledShowAll: {},
  RequestedPicker: { open: Schema.Boolean },
  PickedRepository: { repositoryPath: Schema.String, name: Schema.String },
  AddedWorktree: { repositoryPath: Schema.String },
  FailedAddWorktree: { name: Schema.String, message: Schema.String },
  FailedAction: { message: Schema.String },
  RequestedOpenChanges: OpenChangesFields,
});
type ListMessage = typeof ListMessage.Type;

export class AddTaskFolderRepository extends Command.Service<AddTaskFolderRepository>()(
  "t3/thread/details/AddTaskFolderRepository",
  {
    args: {
      environmentId: EnvironmentId,
      threadId: ThreadId,
      worktreePath: Schema.String,
      repositoryPath: Schema.String,
      name: Schema.String,
    },
    success: ListMessage,
    // apps/web reads the task folder again once its new worktree is there.
    invalidates: ({ environmentId, worktreePath }) => [
      GetTaskFolder.entry({ environmentId, worktreePath }),
    ],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ threadId, repositoryPath, name }) =>
        api.addTaskFolderRepository({ threadId, repositoryPath }).pipe(
          Effect.match({
            onSuccess: () => ListMessage.AddedWorktree({ repositoryPath }),
            onFailure: (error) =>
              ListMessage.FailedAddWorktree({ name, message: detailsActionCause(error) }),
          }),
        );
    }),
  );
}

const ListProps = Schema.Struct({
  ...SectionsProps.fields,
  projectId: ProjectId,
});

const PICKER_NOTICE = "\u0000notice";

const ListModel = Schema.Struct({
  showAll: Schema.Boolean,
  expandedKey: Schema.NullOr(Schema.String),
  pickerOpen: Schema.Boolean,
  /** The repository a new worktree is being added for. */
  addingName: Schema.NullOr(Schema.String),
});

export const RepositoryList = Html.component({
  name: "ThreadDetailsRepositoryList",
  props: ListProps,
  model: ListModel,
  message: ListMessage,
  events: RepositoriesSectionEvents,
  reads: { i18n: I18n, pins: RepositoryPins },
  queries: {
    // A thread in the project folder reaches its tracked repositories; the picker lists them.
    folders: {
      query: ListProjectFolders,
      args: ({ props, model }) =>
        props.worktreePath === null || model.pickerOpen
          ? { environmentId: props.environmentId, projectId: props.projectId }
          : undefined,
      restore: false,
    },
  },
  restore: (model) => ({ ...model, pickerOpen: false, addingName: null }),
})
  .make({
    init: () => ({ showAll: false, expandedKey: null, pickerOpen: false, addingName: null }),
    update: {
      ToggledSection: ($, { key }) =>
        $.evolve({ expandedKey: $.model.expandedKey === key ? null : key }),
      RemovedSection: ($, { key }) =>
        $.run(RepositoryPins.set(unpinRepository($.reads.pins, pinKeyOf($.props), key))),
      ToggledShowAll: ($) => $.evolve({ showAll: !$.model.showAll }),
      RequestedPicker: ($, { open }) => $.evolve({ pickerOpen: open }),
      PickedRepository: ($, { repositoryPath, name }) => {
        const closed = $.evolve({ pickerOpen: false });
        const { props } = $;
        if (props.taskFolder !== null) {
          if (props.threadId === null || props.worktreePath === null || $.model.addingName !== null)
            return closed;
          return closed.evolve({ addingName: name }).run(
            AddTaskFolderRepository.make({
              environmentId: props.environmentId,
              threadId: props.threadId,
              worktreePath: props.worktreePath,
              repositoryPath,
              name,
            }),
          );
        }
        const key = pinKeyOf(props);
        // Pins beyond the visible few would land folded away, out of sight.
        const showAll =
          $.model.showAll || pinsOf($.reads.pins, key).length >= THREAD_REPOSITORY_SECTIONS_VISIBLE;
        return closed
          .evolve({ showAll, expandedKey: repositoryPath })
          .run(RepositoryPins.set(pinRepository($.reads.pins, key, { repositoryPath, name })));
      },
      AddedWorktree: ($, { repositoryPath }) =>
        $.evolve({ addingName: null, showAll: true, expandedKey: repositoryPath }),
      FailedAddWorktree: ($, { name, message }) =>
        $.evolve({ addingName: null }).emit(
          RepositoriesSectionEvents.FailedAction({
            message: `${messagesFor($.reads.i18n.locale)(msg`Could not add ${{ name }}`)}: ${message}`,
          }),
        ),
      FailedAction: ($, { message }) => $.emit(RepositoriesSectionEvents.FailedAction({ message })),
      RequestedOpenChanges: ($, { repositoryPath, scope }) =>
        $.emit(RepositoriesSectionEvents.RequestedOpenChanges({ repositoryPath, scope })),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const props = h.props;
      const folders = h.queries.folders;
      const reachesTracked =
        props.worktreePath === null
          ? Option.match(AsyncResult.value(folders), {
              onNone: () => false,
              onSome: (list) => list.length > 0,
            })
          : props.taskFolder !== null;
      const sections = threadRepositorySections({
        changed: props.changed,
        pinned: pinsOf(h.reads.pins, pinKeyOf(props)),
        threadCwd: props.threadCwd,
        showAll: model.showAll,
        taskFolder: props.taskFolder,
        reachesTracked,
      });
      const offersPicker = reachesTracked && (props.taskFolder === null || props.threadId !== null);
      return h.div.class("flex flex-col").children(
        sections.visible.length === 0 &&
          props.explainsEmpty &&
          reachesTracked &&
          h.p
            .class("px-2.5 py-2 text-xs/5 text-muted-foreground")
            .children(
              props.taskFolder === null
                ? m(msg("Repositories appear here once this thread changes them."))
                : m(msg("This thread has no repository worktrees yet.")),
            ),
        sections.visible.map((section, index) =>
          RepositoryRow(h, {
            key: `repo:${section.key}`,
            props: {
              environmentId: props.environmentId,
              threadId: props.threadId,
              sectionKey: section.key,
              name: section.name,
              cwd: section.cwd,
              expanded: model.expandedKey === section.key,
              removable: section.origin === "pinned",
              overflow: index >= THREAD_REPOSITORY_SECTIONS_VISIBLE,
              showActions: props.showActions,
              showChanges: props.showChanges,
              workspaceRevision: props.workspaceRevision,
              editor: props.editor,
            },
            onEmit: (event) => {
              switch (event._tag) {
                case "Toggled":
                  return ListMessage.ToggledSection({ key: event.key });
                case "Removed":
                  return ListMessage.RemovedSection({ key: event.key });
                case "RequestedOpenChanges":
                  return ListMessage.RequestedOpenChanges({
                    repositoryPath: event.repositoryPath,
                    scope: event.scope,
                  });
                default:
                  return ListMessage.FailedAction({ message: event.message });
              }
            },
          }),
        ),
        (sections.hidden.length > 0 ||
          (model.showAll && sections.visible.length > THREAD_REPOSITORY_SECTIONS_VISIBLE)) &&
          PlainButton(h, { onPress: ListMessage.ToggledShowAll() })
            .attr("aria-expanded", model.showAll ? "true" : "false")
            .class(ROW, TONE_MUTED)
            .children(
              h.span
                .class("ms-6.5", LABEL)
                .children(
                  model.showAll
                    ? m(msg("Show fewer"))
                    : m(msg`Show ${{ count: sections.hidden.length }} more`),
                ),
            ),
        offersPicker && picker(h, m, props, model, folders, sections),
      );
    },
  })
  .pipe(Component.provide(AddTaskFolderRepository.layer));

type ListH = Html.H<ListMessage>;
type ListModel = typeof ListModel.Type;
type ListProps = typeof ListProps.Type;

function pinKeyOf(props: ListProps) {
  return `${props.environmentId}\u0000${props.threadId ?? `draft:${props.threadCwd}`}`;
}

/** apps/web OtherRepositoryItems: the folder list is read only once someone opens the menu. */
function picker(
  h: ListH,
  m: M,
  props: ListProps,
  model: ListModel,
  folders: AsyncResult.AsyncResult<ReadonlyArray<WorkspaceFolder>, DetailsActionError>,
  sections: ThreadRepositorySections,
) {
  const list = Option.getOrNull(AsyncResult.value(folders));
  const repositories =
    list === null
      ? []
      : props.taskFolder === null
        ? pinnableThreadRepositories({ folders: list, sections, threadCwd: props.threadCwd })
        : addableTaskFolderRepositories({ folders: list, taskFolder: props.taskFolder });
  const notice =
    list === null
      ? Option.match(AsyncResult.error(folders), {
          onNone: () => m(msg("Loading repositories...")),
          onSome: (error) => detailsActionCause(error),
        })
      : repositories.length === 0
        ? m(msg("No other repositories"))
        : null;
  const items =
    notice === null
      ? repositories.map((repository) => ({
          value: repository.repositoryPath,
          label: repository.name,
        }))
      : [{ value: PICKER_NOTICE, label: notice, disabled: true }];
  return Menu.Root(h, {
    key: "other-repositories",
    props: { open: model.pickerOpen, items, side: "bottom", align: "start" },
    onEmit: Menu.events(h, {
      onOpen: () => ListMessage.RequestedPicker({ open: true }),
      onClose: () => ListMessage.RequestedPicker({ open: false }),
      onPick: (value) => {
        const repository = repositories.find((entry) => entry.repositoryPath === value);
        return repository === undefined
          ? undefined
          : ListMessage.PickedRepository({
              repositoryPath: repository.repositoryPath,
              name: repository.name,
            });
      },
    }),
    view: (menu) =>
      h.div.class("contents").children(
        menu
          .trigger({ element: h.button })
          .attr("disabled", model.addingName === null ? undefined : "")
          .class(ROW, TONE_MUTED)
          .children(
            icon(h, Plus),
            h.span
              .class(LABEL)
              .children(
                model.addingName === null
                  ? m(msg("Other repositories..."))
                  : m(msg`Adding a worktree of ${{ name: model.addingName }}...`),
              ),
          ),
        Menu.Popup(h, menu).children(
          items.map((item) =>
            Menu.Item(h, menu, { value: item.value })
              .key(item.value)
              .children(
                notice === null && icon(h, FolderGit),
                h.span
                  .class("min-w-0 truncate")
                  .attr("dir", notice === null ? textDirection(item.label) : undefined)
                  .children(item.label),
              ),
          ),
        ),
      ),
  });
}

/**
 * The repositories block of the details card. A new-thread draft names no project, so its project
 * is found from its folder before the list can read the project's tracked folders.
 */
export const RepositoriesSection = Html.component({
  name: "ThreadDetailsRepositories",
  props: SectionsProps,
  model: Schema.Null,
  message: SectionsMessage,
  events: RepositoriesSectionEvents,
  queries: {
    shells: {
      query: LiveShells,
      args: ({ props }) =>
        props.projectId === null ? { environmentId: props.environmentId } : undefined,
      restore: false,
    },
  },
}).make({
  init: () => null,
  update: {
    FailedAction: ($, { message }) => $.emit(RepositoriesSectionEvents.FailedAction({ message })),
    RequestedOpenChanges: ($, { repositoryPath, scope }) =>
      $.emit(RepositoriesSectionEvents.RequestedOpenChanges({ repositoryPath, scope })),
  },
  view: (h) => {
    const props = h.props;
    const projectId =
      props.projectId ??
      Option.match(AsyncResult.value(h.queries.shells), {
        onNone: () => null,
        onSome: (shell) =>
          shell.projects.find((project) => project.workspaceRoot === props.threadCwd)?.id ?? null,
      });
    return h.div.class("contents").children(
      projectId !== null &&
        RepositoryList(h, {
          key: `repositories:${projectId}`,
          props: { ...props, projectId },
          onEmit: (event) =>
            event._tag === "RequestedOpenChanges"
              ? SectionsMessage.RequestedOpenChanges({
                  repositoryPath: event.repositoryPath,
                  scope: event.scope,
                })
              : SectionsMessage.FailedAction({ message: event.message }),
        }),
    );
  },
});
