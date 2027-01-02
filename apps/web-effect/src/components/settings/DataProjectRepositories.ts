import { textDirection } from "@t3tools/shared/textDirection";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Query from "effect/ui/Query";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import {
  filterFilesystemBrowseEntries,
  getFilesystemBrowsePath,
} from "@t3tools/client-runtime/state/filesystem";
import {
  addedTrackedFolders,
  appendBrowsePathSegment,
  ensureBrowseDirectoryPath,
  getBrowseParentPath,
  suggestedTrackedFolders,
} from "@t3tools/client-runtime/state/projects";
import { projectPathWhitespaceMessage } from "@t3tools/client-runtime/operations/projects";
import {
  resolveTrackedFolderInput,
  trackedFolderDisplayPath,
} from "@t3tools/client-runtime/tracked-folders";
import { FilesystemBrowseResult } from "@t3tools/contracts/filesystem";
import { PROJECT_TRACKED_FOLDERS_MAX, ProjectTrackedFolder } from "@t3tools/contracts/project";
import {
  WorkspaceFolder,
  WorkspaceScannedFolder,
  type WorkspaceFolderState,
} from "@t3tools/contracts/workspaceFolders";
import { ProjectId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part, plural } from "gt-i18n";
import type { Marked } from "@t3tools/client-runtime/errors";
import type { M } from "gt-i18n";
import { Folder, Plus } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as SettingsDataApi from "../../services/SettingsDataApi.ts";
import {
  Badge,
  Button,
  Dialog,
  Input,
  Label,
  LucideIcon,
  PlainButton,
  Settings,
} from "../../ui/index.ts";

// apps/web's ProjectRepositoriesSettings: each checkout's tracked folders as they are on disk,
// the folders its `.code-workspace` file names, and AddTrackedFolderDialog's folder browser.

const BROWSE_SUGGESTION_LIMIT = 100;

const FOLDER_STATE_LABELS: Record<WorkspaceFolderState, Marked> = {
  git: msg("Git repository"),
  plain: msg({ context: "a plain folder that is not a Git repository" })`Folder`,
  missing: msg({ context: "folder state: not found on disk" })`Missing`,
};

class ListFolders extends Query.Service<ListFolders>()("settingsData/ListFolders", {
  args: { projectId: ProjectId },
  success: Schema.Array(WorkspaceFolder),
  error: Schema.String,
  // Read from disk: the project's own copy of the list can be a moment behind a clone.
  staleTime: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return ({ projectId }) =>
        api.listFolders(projectId).pipe(Effect.mapError(SettingsDataApi.dataErrorText));
    }),
  );
}

class ScanFolders extends Query.Service<ScanFolders>()("settingsData/ScanFolders", {
  args: { workspaceRoot: Schema.String },
  success: Schema.Array(WorkspaceScannedFolder),
  error: Schema.String,
  staleTime: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return ({ workspaceRoot }) =>
        api.scanFolders(workspaceRoot).pipe(Effect.mapError(SettingsDataApi.dataErrorText));
    }),
  );
}

class BrowseFolders extends Query.Service<BrowseFolders>()("settingsData/BrowseFolders", {
  args: { partialPath: Schema.String, cwd: Schema.String },
  success: FilesystemBrowseResult,
  error: Schema.String,
  // A listing mirrors a directory that can change outside the app; the TTL only keeps the old
  // listing on screen while it refreshes.
  staleTime: 0,
  idleTimeToLive: "5 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return (input) =>
        api.browseFolders(input).pipe(Effect.mapError(SettingsDataApi.dataErrorText));
    }),
  );
}

const DataProjectRepositoriesMember = Schema.Struct({
  id: ProjectId,
  environmentId: EnvironmentId,
  environmentLabel: Schema.NullOr(Schema.String),
  workspaceRoot: Schema.String,
  physicalProjectKey: Schema.String,
  trackedFolders: Schema.Array(ProjectTrackedFolder),
  /** Only the connected environment's checkouts can be read from disk and written. */
  editable: Schema.Boolean,
});
type DataProjectRepositoriesMember = typeof DataProjectRepositoriesMember.Type;

/** The member's id and environment, for a write to its own environment. */
const memberRef = (members: ReadonlyArray<DataProjectRepositoriesMember>, id: ProjectId) => ({
  projectId: id,
  environmentId:
    members.find((member) => member.id === id)?.environmentId ?? members[0]!.environmentId,
});

const DataProjectRepositoriesMessage = UiSchema.TaggedEnum({
  PressedAddFolder: { memberId: ProjectId },
  RequestedCloseDialog: {},
  UpdatedFolderQuery: { query: Schema.String },
  PressedBrowseEntry: { path: Schema.String },
  SubmittedFolder: {},
  PressedTrackFolder: { memberId: ProjectId, folder: ProjectTrackedFolder },
  PressedUntrackFolder: { memberId: ProjectId, path: Schema.String },
  SucceededSaveFolder: { closeDialog: Schema.Boolean },
  FailedSaveFolder: { message: Schema.String },
});
type DataProjectRepositoriesMessage = typeof DataProjectRepositoriesMessage.Type;

class SaveFolder extends Command.Service<SaveFolder>()("settingsData/SaveFolder", {
  args: {
    projectId: ProjectId,
    environmentId: EnvironmentId,
    track: Schema.NullOr(ProjectTrackedFolder),
    untrack: Schema.NullOr(Schema.String),
  },
  success: DataProjectRepositoriesMessage,
  mode: "queue",
  // A track refreshes the list itself, before its dialog closes.
  invalidates: ({ projectId, track }) => (track === null ? [ListFolders.entry({ projectId })] : []),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      const context = yield* Effect.context<ListFolders | Query.Cache>();
      // Add folder stays disabled while the list loads, so the closing dialog could not return
      // focus to it; as apps/web, wait for the refreshed list first.
      const refreshedList = (projectId: ProjectId) =>
        ListFolders.invalidate({ projectId }).pipe(
          Effect.andThen(
            Stream.runHead(
              ListFolders.changes({ projectId }).pipe(
                Stream.filter((result) => !AsyncResult.isInitial(result) && !result.waiting),
              ),
            ),
          ),
          Effect.provideContext(context),
        );
      return ({ projectId, environmentId, track, untrack }) =>
        api
          .updateProject({
            environmentId,
            projectId,
            ...(track !== null ? { trackFolders: [{ path: track.path, name: track.name }] } : {}),
            ...(untrack !== null ? { untrackFolders: [untrack] } : {}),
          })
          .pipe(
            Effect.tap(() => (track === null ? Effect.void : refreshedList(projectId))),
            Effect.match({
              onSuccess: () =>
                DataProjectRepositoriesMessage.SucceededSaveFolder({ closeDialog: track !== null }),
              onFailure: (error) =>
                DataProjectRepositoriesMessage.FailedSaveFolder({
                  message: SettingsDataApi.dataErrorText(error),
                }),
            }),
          );
    }),
  );
}

export const DataProjectRepositoriesEvents = UiSchema.TaggedEnum({
  ChangedFolders: {},
  FailedChange: { message: Schema.String },
});

/** The browse platform of a checkout's machine; only a Windows one takes drive paths. */
const browsePlatform = (workspaceRoot: string) =>
  /^[a-zA-Z]:[\\/]|^\\\\/.test(workspaceRoot) ? "Win32" : "";

const Model = Schema.Struct({
  /** The checkout the Add folder dialog adds to. */
  adding: Schema.NullOr(ProjectId),
  folderQuery: Schema.String,
  saving: Schema.Boolean,
});

const dialogBrowse = (
  model: typeof Model.Type,
  members: ReadonlyArray<DataProjectRepositoriesMember>,
) => {
  const member = members.find((candidate) => candidate.id === model.adding);
  if (member === undefined) return null;
  return {
    member,
    path: getFilesystemBrowsePath(model.folderQuery, browsePlatform(member.workspaceRoot)),
  };
};

export const DataProjectRepositories = Html.component({
  name: "DataProjectRepositories",
  props: Schema.Struct({ members: Schema.Array(DataProjectRepositoriesMember) }),
  model: Model,
  message: DataProjectRepositoriesMessage,
  events: DataProjectRepositoriesEvents,
  reads: { i18n: I18n },
  queries: {
    folders: {
      queryMany: ListFolders,
      args: ({ props }) =>
        props.members.flatMap((member) => (member.editable ? [{ projectId: member.id }] : [])),
    },
    // Only a workspace file's folders are offered: the rest is found without asking.
    scans: {
      queryMany: ScanFolders,
      args: ({ props }) =>
        props.members.flatMap((member) =>
          member.editable ? [{ workspaceRoot: member.workspaceRoot }] : [],
        ),
    },
    browse: {
      query: BrowseFolders,
      args: ({ model, props }) => {
        const browse = dialogBrowse(model, props.members);
        return browse !== null && browse.path.isBrowsing && browse.path.directoryPath.length > 0
          ? { partialPath: browse.path.directoryPath, cwd: browse.member.workspaceRoot }
          : undefined;
      },
    },
  },
  restore: (model) => ({ ...model, adding: null, saving: false }),
})
  .make({
    init: () => ({ adding: null, folderQuery: "", saving: false }),
    update: {
      PressedAddFolder: ($, { memberId }) => {
        const member = $.props.members.find((candidate) => candidate.id === memberId);
        if (member === undefined) return $.model;
        // Repositories next to the project folder are the common case, so the listing starts there.
        const folderQuery =
          getBrowseParentPath(member.workspaceRoot) ??
          ensureBrowseDirectoryPath(member.workspaceRoot);
        return $.evolve({ adding: memberId, folderQuery });
      },
      RequestedCloseDialog: ($) => $.evolve({ adding: null }),
      // apps/web: the folder being added stays the one shown until its save settles.
      UpdatedFolderQuery: ($, { query }) =>
        $.model.saving ? $.model : $.evolve({ folderQuery: query }),
      PressedBrowseEntry: ($, { path }) =>
        $.model.saving ? $.model : $.evolve({ folderQuery: path }),
      SubmittedFolder: ($) => {
        const memberId = $.model.adding;
        const browse = dialogBrowse($.model, $.props.members);
        if (memberId === null || browse === null || $.model.saving) return $.model;
        const listing = AsyncResult.isSuccess($.queries.browse) ? $.queries.browse.value : null;
        const { exactEntry } = filterFilesystemBrowseEntries(
          listing?.entries ?? [],
          browse.path.filterQuery,
        );
        const folder = resolveTrackedFolderInput({
          query: $.model.folderQuery,
          listedDirectoryPath: listing?.parentPath ?? null,
          exactEntryPath: exactEntry?.fullPath ?? null,
          platform: browsePlatform(browse.member.workspaceRoot),
          workspaceRoot: browse.member.workspaceRoot,
        });
        if (folder === null || folder === "ends-in-whitespace") return $.model;
        return $.evolve({ saving: true }).run(
          SaveFolder.make({
            ...memberRef($.props.members, memberId),
            track: folder,
            untrack: null,
          }),
        );
      },
      PressedTrackFolder: ($, { memberId, folder }) =>
        $.model.saving
          ? $.model
          : $.evolve({ saving: true }).run(
              SaveFolder.make({
                ...memberRef($.props.members, memberId),
                track: folder,
                untrack: null,
              }),
            ),
      PressedUntrackFolder: ($, { memberId, path }) =>
        $.model.saving
          ? $.model
          : $.evolve({ saving: true }).run(
              SaveFolder.make({
                ...memberRef($.props.members, memberId),
                track: null,
                untrack: path,
              }),
            ),
      SucceededSaveFolder: ($, { closeDialog }) =>
        $.evolve(closeDialog ? { saving: false, adding: null } : { saving: false }).emit(
          DataProjectRepositoriesEvents.ChangedFolders(),
        ),
      FailedSaveFolder: ($, { message }) =>
        $.evolve({ saving: false }).emit(DataProjectRepositoriesEvents.FailedChange({ message })),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const members = h.props.members;
      const editableMembers = members.filter((member) => member.editable);
      const resultFor = (memberId: ProjectId) => {
        const index = editableMembers.findIndex((member) => member.id === memberId);
        return index < 0 ? null : (h.queries.folders[index]?.result ?? null);
      };
      const scanFor = (memberId: ProjectId) => {
        const index = editableMembers.findIndex((member) => member.id === memberId);
        const result = index < 0 ? null : h.queries.scans[index]?.result;
        return result !== undefined && result !== null && AsyncResult.isSuccess(result)
          ? result.value
          : [];
      };
      const rows = members.flatMap((member) =>
        memberRows(h, m, member, {
          result: resultFor(member.id),
          scanned: scanFor(member.id),
          saving: model.saving,
        }),
      );
      return h.div.class("contents").children(
        rows.length === 0
          ? null
          : Settings.Section(h, {
              title: m(msg("Repositories")),
              id: "project-repositories",
              children: rows,
            }),
        model.adding === null ? null : AddFolderDialog(h, m, model, members, h.queries.browse),
      );
    },
  })
  .pipe(
    Component.provide(ListFolders.layer),
    Component.provide(ScanFolders.layer),
    Component.provide(BrowseFolders.layer),
    Component.provide(SaveFolder.layer.pipe(Layer.provide(ListFolders.layer))),
  );

type H = Html.H<DataProjectRepositoriesMessage>;
type FolderResult = AsyncResult.AsyncResult<ReadonlyArray<WorkspaceFolder>, string> | null;

function memberRows(
  h: H,
  m: M,
  member: DataProjectRepositoriesMember,
  options: {
    readonly result: FolderResult;
    readonly scanned: ReadonlyArray<WorkspaceScannedFolder>;
    readonly saving: boolean;
  },
) {
  const { result, saving } = options;
  const listed = result !== null && AsyncResult.isSuccess(result) ? result.value : null;
  const folders: ReadonlyArray<ProjectTrackedFolder & { readonly state?: WorkspaceFolderState }> =
    listed ?? member.trackedFolders;
  // A save builds on the listed folders, so it waits for the list that follows the last one.
  const disabled =
    !member.editable ||
    saving ||
    (result !== null && (AsyncResult.isInitial(result) || AsyncResult.isWaiting(result)));
  const suggested = member.editable ? suggestedTrackedFolders(folders, options.scanned) : [];
  const key = member.physicalProjectKey;
  const folderPath = (path: string) =>
    h.code
      .class("block max-w-full truncate font-mono")
      .children(trackedFolderDisplayPath(path, member.workspaceRoot));
  return [
    Settings.Row(h, {
      title: member.environmentLabel ?? m(msg("Environment")),
      description: member.workspaceRoot,
      control: Button(h, {
        variant: "outline",
        size: "xs",
        disabled: disabled || addedTrackedFolders(folders).length >= PROJECT_TRACKED_FOLDERS_MAX,
        onPress: DataProjectRepositoriesMessage.PressedAddFolder({ memberId: member.id }),
      }).children(
        LucideIcon(h, Plus, { size: 14 }).attr("class", "size-3.5"),
        m(msg("Add folder")),
      ),
    }).key(`${key}:row`),
    ...(folders.length === 0
      ? [
          h.p
            .key(`${key}:empty`)
            .class("px-3 py-2 text-base text-muted-foreground sm:px-4 sm:text-sm")
            .children(
              m(
                msg(
                  "Repositories inside this folder are part of the project as soon as they are there. Add a folder to bring in one from somewhere else.",
                ),
              ),
            ),
        ]
      : folders.map((folder) =>
          Settings.Row(h, {
            title: h.span.class("flex min-w-0 items-center gap-2").children(
              h.span
                .class("min-w-0 truncate")
                .attr("dir", textDirection(folder.name))
                .children(folder.name),
              folder.state === undefined
                ? null
                : Badge(h, {
                    size: "sm",
                    variant: folder.state === "missing" ? "warning" : "outline",
                  }).children(m(FOLDER_STATE_LABELS[folder.state])),
            ),
            description: folderPath(folder.path),
            // A repository inside the project folder is there for as long as it is on disk.
            control:
              folder.discovered === true
                ? null
                : Button(h, {
                    variant: "ghost",
                    size: "xs",
                    disabled,
                    onPress: DataProjectRepositoriesMessage.PressedUntrackFolder({
                      memberId: member.id,
                      path: folder.path,
                    }),
                  })
                    .attr("aria-label", m(msg`Remove ${{ name: folder.name }} from the project`))
                    .children(m(msg("Remove"))),
            density: "compact",
          }).key(`${key}:${folder.path}`),
        )),
    ...suggested.map((folder) =>
      Settings.Row(h, {
        title: h.span
          .class("flex min-w-0 items-center gap-2")
          .children(
            h.span
              .class("min-w-0 truncate text-muted-foreground")
              .attr("dir", textDirection(folder.name))
              .children(folder.name),
            Badge(h, { size: "sm", variant: "outline" }).children(m(msg("In workspace file"))),
          ),
        description: folderPath(folder.path),
        control: Button(h, {
          variant: "ghost",
          size: "xs",
          disabled,
          onPress: DataProjectRepositoriesMessage.PressedTrackFolder({
            memberId: member.id,
            folder,
          }),
        })
          .attr("aria-label", m(msg`Add ${{ name: folder.name }} to the project`))
          .children(m(msg("Add"))),
        density: "compact",
      }).key(`${key}:suggested:${folder.path}`),
    ),
    result !== null && Option.isSome(AsyncResult.error(result))
      ? h.p
          .key(`${key}:error`)
          .attr("role", "alert")
          .class("px-3 py-2 text-xs text-warning-foreground sm:px-4")
          .children(m(Option.getOrElse(AsyncResult.error(result), () => "")))
      : null,
  ];
}

const BROWSE_ROW =
  "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-start text-sm outline-none hover:bg-muted/50 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50";

function AddFolderDialog(
  h: H,
  m: M,
  model: typeof Model.Type,
  members: ReadonlyArray<DataProjectRepositoriesMember>,
  result: AsyncResult.AsyncResult<FilesystemBrowseResult, string> | undefined,
) {
  const browse = dialogBrowse(model, members);
  const listing = result !== undefined && AsyncResult.isSuccess(result) ? result.value : null;
  const { visibleEntries, exactEntry } = filterFilesystemBrowseEntries(
    listing?.entries ?? [],
    browse?.path.filterQuery ?? "",
  );
  const resolved =
    browse === null
      ? null
      : resolveTrackedFolderInput({
          query: model.folderQuery,
          listedDirectoryPath: listing?.parentPath ?? null,
          exactEntryPath: exactEntry?.fullPath ?? null,
          platform: browsePlatform(browse.member.workspaceRoot),
          workspaceRoot: browse.member.workspaceRoot,
        });
  // Saving trims the path, so a folder whose name ends in whitespace would add its sibling.
  const endsInWhitespace = resolved === "ends-in-whitespace";
  const folder = endsInWhitespace ? null : resolved;
  const parentPath = browse?.path.canBrowseUp ? browse.path.parentPath : null;
  const hiddenCount = Math.max(0, visibleEntries.length - BROWSE_SUGGESTION_LIMIT);
  const directoryPath = browse?.path.directoryPath ?? "";
  const browseArgs = browse !== null && browse.path.isBrowsing && directoryPath.length > 0;
  const browseError =
    result === undefined ? null : Option.getOrElse(AsyncResult.error(result), () => null);
  const folderIcon = () =>
    LucideIcon(h, Folder, { size: 16 }).attr("class", "size-4 shrink-0 text-muted-foreground");
  return Dialog.Root(h, {
    key: "add-folder",
    props: { open: true },
    onEmit: Dialog.events(h, {
      onClose: () => DataProjectRepositoriesMessage.RequestedCloseDialog(),
    }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        resolve: m,
        children: [
          h.form
            .class("flex min-h-0 flex-col")
            .on("submit", () => DataProjectRepositoriesMessage.SubmittedFolder())
            .children(
              Dialog.Header(h).children(
                Dialog.Title(h, dialog).children(m(msg("Add folder"))),
                Dialog.Description(h, dialog).children(
                  m(msg("Track a repository or folder anywhere on this project's machine.")),
                ),
                h.div.class("flex flex-col gap-2 pt-1").children(
                  Label(h)
                    .attr("for", "tracked-folder-path")
                    .children(m(msg("Folder path"))),
                  Input(h, {
                    value: model.folderQuery,
                    monospace: true,
                    onUpdate: (query) =>
                      DataProjectRepositoriesMessage.UpdatedFolderQuery({ query }),
                  })
                    .attr("id", "tracked-folder-path")
                    .attr("autocomplete", "off")
                    .attr("spellcheck", "false")
                    .attr("placeholder", "/path/to/repository")
                    .attr("readonly", model.saving ? "" : undefined),
                ),
              ),
              Dialog.Panel(h).children(
                h.div.class("-mx-2 flex min-h-40 flex-col").children(
                  parentPath === null
                    ? null
                    : PlainButton(h, {
                        onPress: DataProjectRepositoriesMessage.PressedBrowseEntry({
                          path: parentPath,
                        }),
                        props: { disabled: model.saving },
                      })
                        .key("..")
                        .class(BROWSE_ROW)
                        .children(folderIcon(), ".."),
                  ...visibleEntries.slice(0, BROWSE_SUGGESTION_LIMIT).map((entry) =>
                    PlainButton(h, {
                      onPress: DataProjectRepositoriesMessage.PressedBrowseEntry({
                        path: appendBrowsePathSegment(directoryPath, entry.name),
                      }),
                      props: { disabled: model.saving },
                    })
                      .key(entry.fullPath)
                      .class(BROWSE_ROW)
                      .children(
                        folderIcon(),
                        h.span
                          .class("min-w-0 truncate")
                          .attr("dir", textDirection(entry.name))
                          .children(entry.name),
                      ),
                  ),
                  endsInWhitespace
                    ? h.p
                        .attr("role", "alert")
                        .class("px-2 py-1.5 text-sm text-muted-foreground")
                        .children(m(projectPathWhitespaceMessage))
                    : browseError !== null
                      ? h.p
                          .attr("role", "alert")
                          .class("px-2 py-1.5 text-sm text-muted-foreground")
                          .children(m(browseError))
                      : browseArgs && listing === null
                        ? h.p
                            .attr("role", "status")
                            .class("px-2 py-1.5 text-sm text-muted-foreground")
                            .children(m(msg("Loading folders…")))
                        : hiddenCount > 0
                          ? h.p.class("px-2 py-1.5 text-xs text-muted-foreground").children(
                              // Plural so languages such as German can use the singular for one.
                              m(
                                msg`${plural(
                                  { hiddenCount },
                                  {
                                    one: part`${{ hiddenCount }} more. Keep typing to narrow the list.`,
                                    other: part`${{ hiddenCount }} more. Keep typing to narrow the list.`,
                                  },
                                )}`,
                              ),
                            )
                          : null,
                ),
              ),
              Dialog.Footer(h).children(
                Button(h, {
                  variant: "outline",
                  onPress: DataProjectRepositoriesMessage.RequestedCloseDialog(),
                }).children(m(msg("Cancel"))),
                Button(h, {
                  type: "submit",
                  disabled: folder === null || model.saving,
                }).children(m(msg("Add folder"))),
              ),
            ),
        ],
      }),
  });
}
