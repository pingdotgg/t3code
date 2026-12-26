import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Query from "effect/ui/Query";
import * as Router from "effect/ui/Router";
import * as Subscription from "effect/ui/Subscription";
import * as Html from "effect/ui/html/Html";
import { planProjectRemoval, projectDraftMoves } from "@t3tools/client-runtime/state/projects";
import { projectKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { SidebarProjectGroupingMode } from "@t3tools/contracts/settings";
import { ScopedProjectRef } from "@t3tools/contracts/environment";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import { ChevronRight, FolderOpen, FolderPlus, Trash2 } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { AppRoute } from "../../routes.ts";
import { environmentRouter } from "../../queries/environment.ts";
import { T3Server } from "../../services/T3Server.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import * as SettingsDataApi from "../../services/SettingsDataApi.ts";
import {
  Alert,
  Button,
  ConfirmDialog,
  LucideIcon,
  PageEmptyState,
  PlainButton,
  Settings,
  Tooltip,
} from "../../ui/index.ts";
import { ProjectsImportSection } from "./ProjectsImportSection.ts";
import { DataProjectActions } from "./DataProjectActions.ts";
import { ProjectDetail } from "./DataProjectDetail.ts";
import * as ProjectFavicons from "../../services/ProjectFavicons.ts";
import { projectFavicon } from "./DataProjectFavicon.ts";
import { withProjectGroupingOverride, type DataProjectGroup } from "./DataProjectGroups.ts";
import { projectScopeMembers, scopedDataPatch } from "./DataProjectScope.ts";
import { GetArchiveSnapshot } from "../../queries/settings/GetArchiveSnapshot.ts";
import { moveProjectDraftSessions } from "../newThread/draftSession.ts";
import {
  ArchiveSnapshotArgs,
  archiveSnapshotArgs,
  cachedArchiveSnapshot,
  dataSettingsSubscription,
  settledWrite,
  withPendingPatches,
} from "./dataServerSettings.ts";
import {
  DEFAULT_GROUPING,
  effectiveModel,
  groupScopeKey,
  groupsOf,
  ProjectsSettingsEvents,
  ProjectsSettingsMessage,
  ProjectsSettingsModel,
  ProjectUpdate,
  regroupedScopeKey,
  type RemovalShell,
  removalGroup,
  selectedGroup,
} from "./DataProjectsState.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";

// apps/web's ProjectsSettings: a chooser of project groups (one row per repository, as the
// sidebar groups them), then the chosen group's ProjectSettingsPanel (DataProjectDetail.ts).

/** Saves a server settings patch; the page reports a failure in its banner. */
class UpdateDataSettings extends Command.Service<UpdateDataSettings>()(
  "settings/ProjectsSettings/UpdateDataSettings",
  {
    args: { patch: SettingsDataApi.DataSettingsPatch },
    success: SettingsDataApi.DataServerSettings,
    error: SettingsDataApi.DataError,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return ({ patch }) => api.updateSettings(patch);
    }),
  );
}

class FetchProjects extends Command.Service<FetchProjects>()("settingsData/FetchProjects", {
  args: ArchiveSnapshotArgs,
  success: ProjectsSettingsMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const context = yield* Effect.context<GetArchiveSnapshot | Query.Cache>();
      return (args) =>
        cachedArchiveSnapshot(args).pipe(
          Effect.match({
            onSuccess: (archive) => ProjectsSettingsMessage.SucceededFetchProjects({ archive }),
            onFailure: (error) =>
              ProjectsSettingsMessage.FailedFetchProjects({
                message: SettingsDataApi.dataErrorText(error),
              }),
          }),
          Effect.provideContext(context),
        );
    }),
  );
}

class FetchProjectModels extends Command.Service<FetchProjectModels>()(
  "settingsData/FetchProjectModels",
  { args: {}, success: ProjectsSettingsMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return () =>
        api.providerModels.pipe(
          Effect.match({
            onSuccess: (models) => ProjectsSettingsMessage.SucceededFetchProviderModels({ models }),
            onFailure: () => ProjectsSettingsMessage.FailedFetchProviderModels(),
          }),
        );
    }),
  );
}

class FetchFavicons extends Command.Service<FetchFavicons>()("settingsData/FetchFavicons", {
  args: { targets: Schema.Array(ProjectFavicons.FaviconTarget) },
  success: ProjectsSettingsMessage,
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
                ProjectsSettingsMessage.CompletedFetchFavicons({ favicons }),
              ),
            ),
    ),
  );
}

class ChangeProjects extends Command.Service<ChangeProjects>()("settingsData/ChangeProjects", {
  args: { updates: Schema.Array(ProjectUpdate) },
  success: ProjectsSettingsMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return ({ updates }) =>
        Effect.forEach(updates, (update) => api.updateProject(update), { discard: true }).pipe(
          Effect.match({
            onSuccess: () => ProjectsSettingsMessage.SucceededProjectChange(),
            onFailure: (error) =>
              ProjectsSettingsMessage.FailedProjectChange({
                message: SettingsDataApi.dataErrorText(error),
              }),
          }),
        );
    }),
  );
}

/**
 * apps/web reads the shell's threads and sequence as its removal confirm opens: the confirm counts
 * them, and the delete names them so the server refuses threads the confirm never counted.
 */
class ReadRemovalShells extends Command.Service<ReadRemovalShells>()(
  "settingsData/ReadRemovalShells",
  {
    args: {
      memberIds: Schema.Array(ProjectId),
      groupKey: Schema.NullOr(Schema.String),
      environmentIds: Schema.Array(EnvironmentId),
    },
    success: ProjectsSettingsMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<T3Server>();
      const readShell = (environmentId: EnvironmentId) =>
        Stream.runHead(
          route.stream(
            environmentId,
            Stream.unwrap(Effect.map(T3Server, (server) => server.shellStream)),
          ),
        ).pipe(
          // An environment whose shell never arrives sends no thread list, as apps/web before its snapshot.
          Effect.timeoutOption(Duration.seconds(5)),
          Effect.map((shell): RemovalShell => {
            const state = Option.getOrUndefined(Option.flatten(shell));
            return {
              environmentId,
              ...(state?.snapshotSequence === undefined
                ? {}
                : { snapshotSequence: state.snapshotSequence }),
              threads: [
                ...(state?.threads ?? []).map((thread) => ({ ...thread, listed: true })),
                ...(state?.unlistedThreads ?? []).map((thread) => ({ ...thread, listed: false })),
              ].map(({ id, projectId, listed }) => ({ id, projectId, listed })),
              unloaded: state?.olderSettled?.byProject ?? {},
            };
          }),
        );
      return ({ memberIds, groupKey, environmentIds }) =>
        Effect.forEach(environmentIds, readShell, { concurrency: "unbounded" }).pipe(
          Effect.map((shells) =>
            ProjectsSettingsMessage.ReadRemovalShells({ memberIds, groupKey, shells }),
          ),
        );
    }),
  );
}

const lineageOf = (thread: RemovalShell["threads"][number]) => ({
  parentThreadId: null,
  relationshipToParent: null,
  rootThreadId: thread.id,
  ...(thread.listed ? {} : { sideChat: true }),
});

class RemoveProjects extends Command.Service<RemoveProjects>()("settingsData/RemoveProjects", {
  args: {
    projects: Schema.Array(SettingsDataApi.DataProjectRemoval),
    /** Every checkout of the project, the removed ones included: where their drafts can move. */
    checkouts: Schema.Array(ScopedProjectRef),
    leftScope: Schema.NullOr(Schema.String),
  },
  success: ProjectsSettingsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      const checkoutOf = (ref: ScopedProjectRef) => ({
        environmentId: ref.environmentId,
        id: ref.projectId,
      });
      return ({ projects, checkouts, leftScope }) =>
        Effect.gen(function* () {
          const removed: Array<ScopedProjectRef> = [];
          const deleted = yield* Effect.forEach(
            projects,
            (project) =>
              Effect.tap(api.deleteProject(project), () =>
                Effect.sync(() => removed.push(project)),
              ),
            { discard: true },
          ).pipe(Effect.result);
          // Only once every delete settles: a draft moved to a checkout removed next would go too.
          yield* Effect.forEach(
            projectDraftMoves(checkouts.map(checkoutOf), removed.map(checkoutOf)),
            ({ from, to }) =>
              to === undefined
                ? Effect.void
                : moveProjectDraftSessions(
                    { environmentId: from.environmentId, projectId: from.id },
                    { environmentId: to.environmentId, projectId: to.id },
                  ),
            { discard: true },
          );
          return Result.match(deleted, {
            onSuccess: () => ProjectsSettingsMessage.SucceededRemoveMembers({ leftScope }),
            onFailure: (error) =>
              ProjectsSettingsMessage.FailedProjectChange({
                message: SettingsDataApi.dataErrorText(error),
              }),
          });
        });
    }),
  );
}

/** Grouping rules are client settings, so they stay editable without project write access. */
class SaveGroupingOverrides extends Command.Service<SaveGroupingOverrides>()(
  "settingsData/SaveGroupingOverrides",
  {
    args: { overrides: Schema.Record(Schema.String, SidebarProjectGroupingMode) },
    success: ProjectsSettingsMessage,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const core = yield* Effect.serviceOption(SettingsCoreApi.SettingsCoreApi);
      return ({ overrides }) =>
        (Option.isSome(core)
          ? core.value.updateClientSettings({ sidebarProjectGroupingOverrides: overrides })
          : Effect.void
        ).pipe(Effect.as(ProjectsSettingsMessage.SucceededProjectChange()));
    }),
  );
}

const SETTINGS_PROJECTS_ROUTE = AppRoute.SettingsSection({
  params: { section: "projects" },
  search: {},
});

/** apps/web's `selectScope`: the open project lives in the URL, so Back returns to the list. */
const navigateToProject = (scopeKey: string | null, history: "push" | "replace" = "push") =>
  Router.patchSearch(
    AppRoute,
    SETTINGS_PROJECTS_ROUTE,
    { project: scopeKey ?? undefined },
    { history },
  ).pipe(Command.asNoop);

/** Remembers the open group's checkouts before a change that can move them to another group. */
const followGroup = (model: ProjectsSettingsModel, props: SettingsSectionProps) => ({
  ...model,
  followMembers: selectedGroup(model, props)?.members.map((member) => member.id) ?? [],
});

/** Applies updates locally so the page shows them before the server confirms. */
function applyUpdates(
  model: ProjectsSettingsModel,
  updates: ReadonlyArray<ProjectUpdate>,
): ProjectsSettingsModel {
  const archive = model.archive;
  if (archive === null) return model;
  const byId = new Map(updates.map((update) => [update.projectId, update]));
  return {
    ...model,
    error: null,
    archive: {
      ...archive,
      projects: archive.projects.map((project) => {
        const update = byId.get(project.id);
        if (update === undefined) return project;
        const { projectId: _id, ...fields } = update;
        return { ...project, ...fields };
      }),
    },
  };
}

const faviconTargets = (model: ProjectsSettingsModel) =>
  (model.archive?.projects ?? []).map((project) => ({
    id: project.id,
    environmentId: project.environmentId,
    cwd: project.workspaceRoot,
    faviconPath: project.faviconPath,
  }));

/** apps/web's SettingsScopeNotice row: a project group, its state and its folder. */
function groupSecondary(
  group: DataProjectGroup,
  groups: ReadonlyArray<DataProjectGroup>,
  archivedLabel: string,
): string {
  const duplicateName = groups.some(
    (other) => other.projectKey !== group.projectKey && other.displayName === group.displayName,
  );
  const machines = duplicateName
    ? Array.from(
        new Set(group.members.map((member) => member.environmentLabel ?? member.environmentId)),
      )
    : [];
  return [
    ...(group.archived ? [archivedLabel] : []),
    ...machines,
    group.representative.workspaceRoot,
  ].join(" · ");
}

const ITEM_ROW =
  "first:rounded-t-xl last:rounded-b-xl px-3 py-3 sm:px-4 flex w-full min-w-0 cursor-pointer items-center gap-3 text-left outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

const GROUP_CARD =
  "relative overflow-visible rounded-xl border border-border/60 bg-card/40 text-foreground shadow-xs/5 *:not-first:border-t *:not-first:border-border/50";

type ProjectsStep = Component.Update<
  ProjectsSettingsModel,
  ProjectsSettingsMessage,
  ProjectsSettingsEvents,
  SettingsSectionProps
>;

/** Writes the same fields to every checkout of the open group. */
const updateGroup = (
  $: ProjectsStep,
  fields: Omit<ProjectUpdate, "projectId" | "environmentId">,
) => {
  const group = selectedGroup($.model, $.props);
  if (group === null) return $.model;
  const updates = group.members.map((member) => ({
    environmentId: member.environmentId,
    projectId: member.id,
    ...fields,
  }));
  return $.set({ ...applyUpdates($.model, updates), dialog: "none" }).run(
    ChangeProjects.make({ updates }),
  );
};

/**
 * apps/web's project-scoped write: the project's defaults are overrides in the environment's
 * settings, one entry per checkout in scope. Shown at once, before the server confirms.
 */
const updateProjectSettings = ($: ProjectsStep, patch: SettingsDataApi.DataSettingsPatch) => {
  const settings = $.model.settings;
  const scoped = scopedDataPatch(settings, patch, projectScopeMembers($.props));
  if (settings === null || "refused" in scoped) return $.model;
  return $.evolve({
    settings: SettingsDataApi.applyDataSettingsPatch(settings, scoped.patch),
    pendingPatches: [...$.model.pendingPatches, scoped.patch],
    error: null,
  }).run(
    UpdateDataSettings.make({ patch: scoped.patch }).pipe(
      Command.match({
        onSuccess: (next) =>
          ProjectsSettingsMessage.SucceededUpdateDataSettings({ settings: next }),
        onFailure: (error) =>
          ProjectsSettingsMessage.FailedUpdateDataSettings({
            message: SettingsDataApi.dataErrorText(error),
          }),
      }),
    ),
  );
};

export const ProjectsSettings = Html.component({
  name: "ProjectsSettings",
  props: SettingsSectionProps,
  model: ProjectsSettingsModel,
  message: ProjectsSettingsMessage,
  events: ProjectsSettingsEvents,
  reads: { i18n: I18n },
  // A removal confirm open when the page left history doesn't come back with it.
  restore: (model) =>
    model.confirming?.open === true
      ? { ...model, confirming: null, busy: false }
      : { ...model, confirming: null },
})
  .make({
    init: ($) =>
      $.set({
        archive: null,
        models: [],
        settings: null,
        pendingPatches: [],
        grouping: DEFAULT_GROUPING,
        favicons: {},
        nameDraft: null,
        dialog: "none",
        busy: false,
        error: null,
        followMembers: [],
        confirming: null,
      }).run(FetchProjects.make(archiveSnapshotArgs($.props, false)), FetchProjectModels.make({})),
    update: {
      SucceededFetchProjects: ($, { archive }) => {
        const next = { ...$.model, archive };
        return $.set(next).run(FetchFavicons.make({ targets: faviconTargets(next) }));
      },
      FailedFetchProjects: ($, { message }) =>
        $.evolve({ error: messagesFor($.reads.i18n.locale)(message) }),
      SucceededFetchProviderModels: ($, { models }) => $.evolve({ models }),
      FailedFetchProviderModels: ($) => $.model,
      CompletedFetchFavicons: ($, { favicons }) => $.evolve({ favicons }),
      ReceivedSettings: ($, { settings }) =>
        $.evolve({ settings: withPendingPatches(settings, $.model.pendingPatches) }),
      SucceededUpdateDataSettings: ($, { settings }) =>
        $.evolve(settledWrite(settings, $.model.pendingPatches)),
      FailedUpdateDataSettings: ($, { message }) =>
        $.evolve({
          error: messagesFor($.reads.i18n.locale)(message),
          pendingPatches: (patches) => patches.slice(1),
        }),
      ReceivedGrouping: ($, { grouping }) => $.evolve({ grouping }),
      PressedAddProject: ($) => $.emit(ProjectsSettingsEvents.RequestedAddProject()),
      PressedProjectGroup: ($, { scopeKey }) =>
        $.evolve({ nameDraft: null, dialog: "none", error: null, followMembers: [] }).run(
          navigateToProject(scopeKey),
        ),
      PickedProjectModel: ($, { instanceId, model: picked }) =>
        updateProjectSettings($, {
          defaultModelSelection: { instanceId, model: picked },
        }),
      ChangedProjectModelOptions: ($, { options }) => {
        const current = effectiveModel($.model, $.props);
        if (current === null) return $.model;
        return updateProjectSettings($, {
          defaultModelSelection: { ...current, options: options.map((option) => ({ ...option })) },
        });
      },
      PressedResetModel: ($) => updateProjectSettings($, { defaultModelSelection: null }),
      PressedResetWorkspace: ($) => updateProjectSettings($, { defaultThreadEnvMode: null }),
      UpdatedNameDraft: ($, { value }) => $.evolve({ nameDraft: value }),
      CancelledNameDraft: ($) => $.evolve({ nameDraft: null }),
      CommittedName: ($, { value }) => {
        const group = selectedGroup($.model, $.props);
        const title = value.trim();
        if (group === null) return $.evolve({ nameDraft: null });
        if (!title)
          return $.evolve({
            nameDraft: null,
            error: messagesFor($.reads.i18n.locale)(msg("Project title cannot be empty")),
          });
        const updates = group.members
          .filter((member) => member.title !== title)
          .map((member) => ({ environmentId: member.environmentId, projectId: member.id, title }));
        if (updates.length === 0) return $.evolve({ nameDraft: null });
        return $.set({ ...applyUpdates($.model, updates), nameDraft: null }).run(
          ChangeProjects.make({ updates }),
        );
      },
      ToggledPinned: ($) => {
        const group = selectedGroup($.model, $.props);
        return group === null ? $.model : updateGroup($, { pinned: !group.pinned });
      },
      PressedArchiveProject: ($) => {
        const group = selectedGroup($.model, $.props);
        return group === null ? $.model : updateGroup($, { archived: !group.archived });
      },
      SelectedWorkspace: ($, { mode }) => updateProjectSettings($, { defaultThreadEnvMode: mode }),
      PressedChooseIcon: ($) => $.evolve({ dialog: "icon" }),
      PickedIcon: ($, { icon }) => updateGroup($, { projectIcon: icon, faviconPath: null }),
      CancelledIconPicker: ($) => $.evolve({ dialog: "none" }),
      PressedChooseFile: ($) => $.evolve({ dialog: "file" }),
      PickedFaviconFile: ($, { path }) => updateGroup($, { projectIcon: null, faviconPath: path }),
      CancelledFilePicker: ($) => $.evolve({ dialog: "none" }),
      PressedResetIcon: ($) => updateGroup($, { projectIcon: null, faviconPath: null }),
      SelectedGroupingRule: ($, { overrideKey, selection }) => {
        const overrides = withProjectGroupingOverride(
          $.model.grouping.overrides,
          overrideKey,
          selection,
        );
        return $.set({
          ...followGroup($.model, $.props),
          grouping: { ...$.model.grouping, overrides },
        }).run(SaveGroupingOverrides.make({ overrides }));
      },
      PressedRemoveMembers: ($, { memberIds, groupKey }) => {
        const group = removalGroup($.model, $.props, groupKey);
        if (group === null || $.model.busy) return $.model;
        const environmentIds = [
          ...new Set(
            group.members
              .filter((member) => memberIds.includes(member.id))
              .map((member) => member.environmentId),
          ),
        ];
        return $.evolve({ busy: true, error: null }).run(
          ReadRemovalShells.make({ memberIds, groupKey, environmentIds }),
        );
      },
      ReadRemovalShells: ($, { memberIds, groupKey, shells }) => {
        const group = removalGroup($.model, $.props, groupKey);
        if (group === null) return $.evolve({ busy: false });
        const members = group.members.filter((member) => memberIds.includes(member.id));
        const m = messagesFor($.reads.i18n.locale);
        const { confirmationMessage, isWholeGroup, confirmedThreads } = planProjectRemoval(
          {
            members,
            groupMemberCount: group.members.length,
            hasOtherMembers: false,
            checkouts: group.members,
            displayName: group.displayName,
            threads: shells.flatMap((shell) =>
              shell.threads.map((thread) => ({
                id: thread.id,
                environmentId: shell.environmentId,
                projectId: thread.projectId,
                lineage: lineageOf(thread),
              })),
            ),
            unloadedThreadCount: members.reduce(
              (sum, member) =>
                sum +
                (shells.find((shell) => shell.environmentId === member.environmentId)?.unloaded[
                  projectKey({ environmentId: member.environmentId, projectId: member.id })
                ] ?? 0),
              0,
            ),
            snapshotSequence: (environmentId) =>
              shells.find((shell) => shell.environmentId === environmentId)?.snapshotSequence,
          },
          m,
        );
        const [title = "", ...rest] = confirmationMessage.split("\n");
        const question = {
          title,
          description: rest.join("\n"),
          confirmLabel: m(msg({ context: "verb, removes a checkout" })`Remove`),
          destructive: true,
        };
        const removal = {
          projects: members.map((member) => ({
            environmentId: member.environmentId,
            projectId: member.id,
            ...confirmedThreads(member),
          })),
          checkouts: group.members.map((member) => ({
            environmentId: member.environmentId,
            projectId: member.id,
          })),
          leftScope: isWholeGroup ? ($.props.projectScope ?? null) : null,
        };
        return $.evolve({ confirming: ConfirmDialog.opened(question, removal) });
      },
      PressedConfirmRemoveMembers: ($) => {
        const confirming = $.model.confirming;
        if (confirming === null || !confirming.open) return $.model;
        return $.evolve({ confirming: ConfirmDialog.closed }).run(
          RemoveProjects.make(confirming.subject),
        );
      },
      CancelledRemoveMembers: ($) =>
        $.model.confirming?.open === true
          ? $.evolve({ confirming: ConfirmDialog.closed, busy: false })
          : $.model,
      SucceededRemoveMembers: ($, { leftScope }) => {
        const step = $.evolve({ busy: false }).run(
          FetchProjects.make(archiveSnapshotArgs($.props, true)),
        );
        // Leave only the removed project's page: the user may have moved on while it ran.
        const stillOpen = leftScope !== null && $.props.projectScope === leftScope;
        return stillOpen ? step.run(navigateToProject(null)) : step;
      },
      SucceededProjectChange: ($) =>
        $.set({ ...followGroup($.model, $.props), busy: false }).run(
          FetchProjects.make(archiveSnapshotArgs($.props, true)),
        ),
      FollowedRegroupedProject: ($, { scopeKey }) =>
        $.evolve({ followMembers: [] }).run(navigateToProject(scopeKey, "replace")),
      FailedProjectChange: ($, { message }) =>
        $.evolve({ busy: false, error: messagesFor($.reads.i18n.locale)(message) }).run(
          FetchProjects.make(archiveSnapshotArgs($.props, true)),
        ),
    },
    subscriptions: ($) => [
      Subscription.make(
        "follow-regrouped-project",
        regroupedScopeKey($.model, $.props) ?? "",
        (scopeKey) =>
          scopeKey === ""
            ? Stream.empty
            : Stream.make(ProjectsSettingsMessage.FollowedRegroupedProject({ scopeKey })),
      ),
      dataSettingsSubscription<ProjectsSettingsMessage>(
        (settings) => ProjectsSettingsMessage.ReceivedSettings({ settings }),
        (message) => ProjectsSettingsMessage.FailedFetchProjects({ message }),
      ),
      Subscription.make(
        "project-grouping",
        Stream.unwrap(
          Effect.map(Effect.serviceOption(SettingsCoreApi.SettingsCoreApi), (core) =>
            Option.isNone(core)
              ? Stream.empty
              : core.value.clientSettings.pipe(
                  Stream.map((settings) =>
                    ProjectsSettingsMessage.ReceivedGrouping({
                      grouping: {
                        mode: settings.sidebarProjectGroupingMode,
                        overrides: settings.sidebarProjectGroupingOverrides,
                      },
                    }),
                  ),
                ),
          ),
        ),
      ),
    ],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const group = selectedGroup(model, h.props);
      const errorAlert = model.error ? Alert(h, { variant: "error" }).children(model.error) : null;
      if (group !== null) {
        return Settings.Page(h, { gap: "tight" }).children(
          errorAlert,
          ProjectDetail(h, m, model, group, h.props),
          ConfirmDialog.Root(h, {
            m,
            state: model.confirming,
            onConfirm: ProjectsSettingsMessage.PressedConfirmRemoveMembers(),
            onCancel: ProjectsSettingsMessage.CancelledRemoveMembers(),
          }),
        );
      }
      const groups = groupsOf(model, h.props);
      if ((h.props.projectScope ?? null) !== null) {
        // apps/web's ProjectSettingsPanel without a match for `?project=`.
        return Settings.Page(h).children(
          errorAlert,
          model.archive === null
            ? null
            : h.div
                .class("flex flex-1 items-center justify-center p-8 text-sm text-muted-foreground")
                .children(
                  groups.length === 0
                    ? m(msg("Add a project from the sidebar to configure it here."))
                    : m(msg("This project is no longer available.")),
                ),
          ProjectsImportSection(h, m, h.props.importEnvironment ?? null),
        );
      }
      // apps/web's projectScopeMenuGroups: a picked machine lists only its own projects.
      const machine = h.props.environmentId ?? null;
      const shown =
        machine === null
          ? groups
          : groups.filter((entry) =>
              entry.members.some((member) => member.environmentId === machine),
            );
      const archivedLabel = m(msg({ context: "project state" })`Archived`);
      return Settings.Page(h, { gap: "tight" })
        .class("min-h-full")
        .children(
          errorAlert,
          h.div.class("flex flex-1 flex-col justify-center gap-4").children(
            PageEmptyState(h, {
              icon: LucideIcon(h, FolderOpen, { size: 18 }),
              title: m(msg("Choose a project")),
              description: m(
                msg("Choose a project to manage its name, icon, checkouts and actions."),
              ),
              children: [
                Button(h, {
                  size: "sm",
                  variant: "outline",
                  onPress: ProjectsSettingsMessage.PressedAddProject(),
                }).children(LucideIcon(h, FolderPlus, { size: 16 }), m(msg("Add project"))),
              ],
            }),
            ProjectsImportSection(h, m, h.props.importEnvironment ?? null),
            shown.length > 0
              ? Settings.Section(h, {
                  title: m(msg("Your projects")),
                  plain: true,
                  children: [
                    h.div
                      .attr("data-slot", "settings-group")
                      .class(GROUP_CARD)
                      .children(
                        shown.map((entry) => {
                          const secondary = groupSecondary(entry, shown, archivedLabel);
                          // apps/web's ProjectList: a picked machine removes only its own checkouts.
                          const members = entry.members.filter(
                            (member) => machine === null || member.environmentId === machine,
                          );
                          const removeLabel =
                            members.length < entry.members.length
                              ? m(msg("Remove checkout"))
                              : m(msg("Remove project"));
                          const row = PlainButton(h, {
                            onPress: ProjectsSettingsMessage.PressedProjectGroup({
                              scopeKey: groupScopeKey(entry, h.props),
                            }),
                          })
                            .class(
                              ITEM_ROW,
                              "first:rounded-[inherit] group-hover/choice:bg-accent/50",
                            )
                            .children(
                              projectFavicon(
                                h,
                                {
                                  id: entry.representative.id,
                                  title: entry.displayName,
                                  projectIcon: entry.representative.projectIcon,
                                },
                                model.favicons,
                                16,
                              ),
                              h.span
                                .class("flex min-w-0 flex-1 items-baseline gap-2")
                                .children(
                                  h.span
                                    .class("min-w-0 truncate text-sm font-medium")
                                    .children(entry.displayName),
                                  h.span
                                    .class("min-w-16 flex-1 truncate text-xs text-muted-foreground")
                                    .attr("title", secondary)
                                    .children(secondary),
                                ),
                              h.span
                                .attr("aria-hidden", "true")
                                .class("hidden w-6 shrink-0 sm:block"),
                              LucideIcon(h, ChevronRight, { size: 16 }).attr(
                                "class",
                                "size-4 shrink-0 text-muted-foreground",
                              ),
                            );
                          return h.div
                            .key(entry.projectKey)
                            .class("group/choice relative first:rounded-t-xl last:rounded-b-xl")
                            .children(
                              row,
                              // Shown on hover, on focus and always on touch; phones leave it out.
                              h.span
                                .class(
                                  "absolute inset-y-0 end-11 hidden items-center opacity-0 transition-opacity group-focus-within/choice:opacity-100 group-hover/choice:opacity-100 pointer-coarse:opacity-100 sm:flex",
                                )
                                .children(
                                  Tooltip.Trigger(h, {
                                    key: `remove:${entry.projectKey}`,
                                    label: removeLabel,
                                    control: Button(h, {
                                      size: "icon-xs",
                                      variant: "ghost-destructive",
                                      disabled: model.busy,
                                      onPress: ProjectsSettingsMessage.PressedRemoveMembers({
                                        memberIds: members.map((member) => member.id),
                                        groupKey: entry.projectKey,
                                      }),
                                    })
                                      .attr(
                                        "aria-label",
                                        m(msg`Remove ${{ name: entry.displayName }}`),
                                      )
                                      .children(LucideIcon(h, Trash2, { size: 14 })),
                                  }),
                                ),
                            );
                        }),
                      ),
                  ],
                })
              : null,
            // apps/web's ProjectActionsSettings at "All projects": the environment's default actions.
            DataProjectActions(h, {
              key: "actions-all-projects",
              props: { members: [], section: h.props, allProjects: true },
            }),
          ),
          ConfirmDialog.Root(h, {
            m,
            state: model.confirming,
            onConfirm: ProjectsSettingsMessage.PressedConfirmRemoveMembers(),
            onCancel: ProjectsSettingsMessage.CancelledRemoveMembers(),
          }),
        );
    },
  })
  .pipe(
    Component.provide(FetchProjects.layer),
    Component.provide(GetArchiveSnapshot.layer),
    Component.provide(FetchProjectModels.layer),
    Component.provide(FetchFavicons.layer),
    Component.provide(ChangeProjects.layer),
    Component.provide(ReadRemovalShells.layer),
    Component.provide(RemoveProjects.layer),
    Component.provide(SaveGroupingOverrides.layer),
    Component.provide(UpdateDataSettings.layer),
  );

export { ProjectsSettingsMessage, ProjectsSettingsModel };
