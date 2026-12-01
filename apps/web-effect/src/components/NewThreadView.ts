import { Command, Component, Router, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import {
  DEFAULT_MODEL_BY_PROVIDER,
  defaultInstanceIdForDriver,
  type ModelSelection,
  ProjectId,
  resolveProjectProviderInstanceEnabled,
  type ServerConfig as ServerConfigValue,
  type ServerProvider,
  type ServerSettings,
  EnvironmentId,
  ScopedProjectRef,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Folder, FolderGit2, FolderPlus, GitBranch, History, Laptop } from "lucide";
import { msg } from "gt-i18n";
import { projectKey } from "@t3tools/client-runtime/state/entities";
import {
  deriveLogicalProjectKeyFromSettings,
  deriveProjectGroupLabel,
  selectGroupDefaultProject,
} from "@t3tools/client-runtime/state/project-grouping";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Option from "effect/Option";

import { I18n } from "../i18n/I18n.ts";
import { messagesFor } from "../i18n/messages.ts";
import {
  DEV_REPLAY_PROVIDER,
  ProjectItem,
  projectRefOf,
  ProviderModelOption,
  UploadedAttachment,
} from "../model.ts";
import { DEFAULT_PROJECT_GROUPING } from "../lib/projectGroups.ts";
import { storedJson } from "../lib/storage.ts";
import { AppRoute, DraftId, threadRoute } from "../routes.ts";
import * as ComposerApi from "../services/ComposerApi.ts";
import * as Environments from "../services/Environments.ts";
import { ThreadDetailsCard } from "./thread/ThreadDetailsCard.ts";
import * as EnvironmentServices from "../services/EnvironmentServices.ts";
import * as ProjectFavicons from "../services/ProjectFavicons.ts";
import * as ServerConfig from "../services/ServerConfig.ts";
import * as T3Server from "../services/T3Server.ts";
import { Alert, Button, InlineButton, Input, LucideIcon, Menu, Popover } from "../ui/index.ts";
import { Composer } from "./Composer.ts";
import { ProjectAvatar } from "./sidebar/sidebarVisuals.ts";
import {
  compatibleRuntimeModes,
  isRuntimeModeValue,
  modelKey,
  RUNTIME_MODE_CONFIG,
} from "./composer/composerLogic.ts";
import {
  permissionItems,
  PermissionsSection,
  RuntimeModeIcon,
} from "./composer/ComposerControls.ts";
import {
  LaunchThreadInput,
  ModelChoice,
  ModelOptionSelection,
  RuntimeModeValue,
  ThreadMention,
} from "./composer/composerSchemas.ts";

export const NewThreadEnvironment = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  /** Tells two environments with the same name apart, as `environmentDisplayLabel` shows. */
  address: Schema.optional(Schema.NullOr(Schema.String)),
});
export type NewThreadEnvironment = typeof NewThreadEnvironment.Type;

/** Each environment with its picker label, " · host" added when two share a name. */
const labelledEnvironments = (environments: ReadonlyArray<NewThreadEnvironment>) => {
  const entries = environments.map((env) => ({ ...env, address: env.address ?? null }));
  return entries.map((env) => ({
    ...env,
    label: Environments.environmentDisplayLabel(env, entries),
  }));
};

export const NewThreadProps = Schema.Struct({
  /** Projects of every environment; the view lists the selected environment's. */
  projects: Schema.Array(ProjectItem),
  /** The primary environment's models; another environment's arrive from its config. */
  primaryEnvironmentId: EnvironmentId,
  modelOptions: Schema.Array(ProviderModelOption),
  /** Connected environments to start in; the picker shows when there are several. */
  environments: Schema.optional(Schema.Array(NewThreadEnvironment)),
  /** The project picked in the palette's "New thread in..." page; absent opens the first. */
  initialProject: Schema.optional(ScopedProjectRef),
  /** The draft session this view edits (`/draft/:draftId`); its pickers persist under the id. */
  draftId: Schema.optional(DraftId),
  /**
   * App renders `AppRoute.Draft`: without a `draftId` the view mints a draft session from its
   * initial state and replaces the route with `/draft/<id>`, as apps/web opens drafts.
   */
  draftRouting: Schema.optional(Schema.Boolean),
  /** `/new?noProject=true` (`chat.newWithoutProject`): the draft starts in the scratch project. */
  startWithoutProject: Schema.optional(Schema.Boolean),
  /** The branch a fresh draft starts on, such as from "New thread on <branch>". */
  initialBranch: Schema.optional(Schema.String),
});
export type NewThreadProps = typeof NewThreadProps.Type;

/** "previous" reuses the project's most recently updated worktree, as apps/web's picker offers. */
const EnvMode = Schema.Literals(["local", "worktree", "previous"]);
type EnvMode = typeof EnvMode.Type;
const InteractionMode = Schema.Literals(["default", "plan"]);

/** What a draft session keeps across navigation and reload. */
const DraftSession = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: Schema.NullOr(ProjectId),
  /** Started without a project: the scratch project is looked up when the draft opens. */
  scratch: Schema.Boolean,
  pickedModel: Schema.NullOr(ModelChoice),
  extraModels: Schema.Array(ModelChoice),
  interactionMode: InteractionMode,
  runtimeMode: RuntimeModeValue,
  envMode: EnvMode,
  selectedBranch: Schema.NullOr(Schema.String),
});
type DraftSession = typeof DraftSession.Type;

/** Storage key prefix of draft sessions; the sidebar lists and discards drafts by it. */
export const DRAFT_SESSION_STORAGE_PREFIX = "t3code.effect.draftSession.";
/** The composer draft (text, attachments) of a draft session, under ComposerApi's draft store. */
export const draftComposerKey = (draftId: DraftId) => `draft:${draftId}`;
const draftSessionStore = (draftId: DraftId) =>
  storedJson(`${DRAFT_SESSION_STORAGE_PREFIX}${draftId}`, DraftSession);
const Picker = Schema.Literals([
  "none",
  "environment",
  "project",
  "workspace",
  "branch",
  "permissions",
]);

export const NewThreadModel = Schema.Struct({
  /** The environment the thread starts in. */
  selectedEnvironmentId: EnvironmentId,
  /** The selected environment's models, once its config arrives. */
  environmentModelOptions: Schema.NullOr(Schema.Array(ProviderModelOption)),
  selectedProjectId: Schema.NullOr(ProjectId),
  /** The model the user picked, or null to follow the project's default. */
  pickedModel: Schema.NullOr(ModelChoice),
  /** apps/web's default for a new thread in the selected project, from the server's settings. */
  serverDefault: Schema.NullOr(Schema.Struct({ projectId: ProjectId, model: ModelChoice })),
  /** More models to start the same prompt on, each in its own worktree. */
  extraModels: Schema.Array(ModelChoice),
  interactionMode: InteractionMode,
  runtimeMode: RuntimeModeValue,
  envMode: EnvMode,
  refs: Schema.Array(ComposerApi.DraftRef),
  refsCwd: Schema.NullOr(Schema.String),
  /** The draft session this view persists to; null until minted or without draft routing. */
  draftId: Schema.NullOr(DraftId),
  /** Waiting for the scratch project ("start without a project"). */
  scratch: Schema.Boolean,
  /** The environment's scratch folder, from its server config; null when it offers none. */
  scratchRoot: Schema.NullOr(Schema.String),
  previousWorktree: Schema.NullOr(ComposerApi.PreviousWorktree),
  projectQuery: Schema.String,
  favicons: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  selectedBranch: Schema.NullOr(Schema.String),
  branchQuery: Schema.String,
  picker: Picker,
  error: Schema.NullOr(Schema.String),
  multipleModelsSupported: Schema.Boolean,
});
export type NewThreadModel = typeof NewThreadModel.Type;

export const NewThreadMessage = UiSchema.TaggedEnum({
  SelectedEnvironment: { environmentId: EnvironmentId },
  ReceivedEnvironmentModels: { models: Schema.Array(ProviderModelOption) },
  ReceivedMultipleModelsSupport: { supported: Schema.Boolean },
  ReceivedServerDefaultModel: { projectId: ProjectId, model: Schema.NullOr(ModelChoice) },
  SelectedProject: { projectId: ProjectId },
  SelectedComposerModel: ModelChoice.fields,
  SelectedComposerInteractionMode: { interactionMode: InteractionMode },
  SelectedComposerRuntimeMode: { runtimeMode: RuntimeModeValue },
  SelectedEnvMode: { envMode: EnvMode },
  ToggledComposerModel: ModelChoice.fields,
  RequestedOpenPicker: { picker: Picker },
  RequestedClosePicker: {},
  UpdatedBranchQuery: { query: Schema.String },
  PickedBranch: { branch: Schema.String },
  LoadedRefs: { cwd: Schema.String, refs: Schema.Array(ComposerApi.DraftRef) },
  SubmittedComposerPrompt: {
    text: Schema.String,
    attachments: Schema.Array(UploadedAttachment),
    modelOptions: Schema.Array(ModelOptionSelection),
    threadMentions: Schema.Array(ThreadMention),
    background: Schema.Boolean,
  },
  SucceededLaunchThread: { threadId: ThreadId, background: Schema.Boolean },
  FailedLaunchThread: { message: Schema.String },
  MintedDraft: { draftId: DraftId },
  ReceivedScratchRoot: { root: Schema.NullOr(Schema.String) },
  PressedStartWithoutProject: {},
  SucceededEnsureScratch: { projectId: ProjectId },
  ReceivedPreviousWorktree: {
    projectId: ProjectId,
    seed: Schema.NullOr(ComposerApi.PreviousWorktree),
  },
  UpdatedProjectQuery: { query: Schema.String },
  PressedAddProject: {},
  ReceivedFavicons: { favicons: Schema.Record(Schema.String, Schema.NullOr(Schema.String)) },
  PressedComposerCommand: { command: Schema.String },
});
export type NewThreadMessage = typeof NewThreadMessage.Type;

export const NewThreadEvents = UiSchema.TaggedEnum({
  StartedThread: { thread: ScopedThreadRef },
  /** "Add project" in the project picker; App opens the sidebar's add-project field. */
  RequestedAddProject: {},
});
export type NewThreadEvents = typeof NewThreadEvents.Type;

/** Starts one thread per model; the first one opens unless started in the background. */
class LaunchThreads extends Command.Service<LaunchThreads>()("t3/NewThreadLaunch", {
  args: { inputs: Schema.Array(LaunchThreadInput), background: Schema.Boolean },
  success: NewThreadMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      return ({ inputs, background }) =>
        Effect.forEach(inputs, (input) => api.launchThread(input)).pipe(
          Effect.match({
            onSuccess: ([threadId]) =>
              threadId === undefined
                ? NewThreadMessage.FailedLaunchThread({ message: msg("No model to start.") })
                : NewThreadMessage.SucceededLaunchThread({ threadId, background }),
            onFailure: (error) =>
              NewThreadMessage.FailedLaunchThread({
                message: ComposerApi.composerErrorText(error),
              }),
          }),
        );
    }),
  );
}

/** Writes the session, then hands its fresh id back so the view can open `/draft/<id>`. */
class MintDraft extends Command.Service<MintDraft>()("t3/NewThreadMintDraft", {
  args: { session: DraftSession },
  success: NewThreadMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ session }) =>
      Effect.sync(() => {
        const draftId = DraftId.make(SecureRandom.uuidV4Unsafe());
        draftSessionStore(draftId).write(session);
        return NewThreadMessage.MintedDraft({ draftId });
      }),
    ),
  );
}

class EnsureScratch extends Command.Service<EnsureScratch>()("t3/NewThreadEnsureScratch", {
  args: {},
  success: NewThreadMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      return () =>
        api.ensureScratchProject.pipe(
          Effect.match({
            onSuccess: (projectId) => NewThreadMessage.SucceededEnsureScratch({ projectId }),
            onFailure: (error) =>
              NewThreadMessage.FailedLaunchThread({
                message: ComposerApi.composerErrorText(error),
              }),
          }),
        );
    }),
  );
}

const projectsIn = (props: NewThreadProps, environmentId: EnvironmentId) =>
  props.projects.filter((p) => p.environmentId === environmentId);

const projectOf = (model: NewThreadModel, props: NewThreadProps) => {
  const projects = projectsIn(props, model.selectedEnvironmentId);
  const picked = projects.find((p) => p.id === model.selectedProjectId);
  // Waiting for the scratch project: no other project stands in for it.
  if (model.scratch && picked === undefined) return undefined;
  return picked ?? pickableProjects(projects, model.scratchRoot)[0]?.project;
};

const isScratch = (project: ProjectItem, scratchRoot: string | null) =>
  isScratchProject(project, scratchRoot);

interface PickableProject {
  readonly project: ProjectItem;
  /** The repository group's name, as apps/web's picker labels it. */
  readonly label: string;
  /** Projects folded under this row, itself included. */
  readonly members: ReadonlyArray<ProjectItem>;
}

/**
 * apps/web's project picker rows (pickableProjectGroups): open projects, pinned first, one row per
 * repository group, without the scratch project, which "start without a project" opens.
 */
function pickableProjects(
  projects: ReadonlyArray<ProjectItem>,
  scratchRoot: string | null,
): ReadonlyArray<PickableProject> {
  const groups = new Map<string, Array<ProjectItem>>();
  for (const project of projects) {
    if (project.archived === true || isScratch(project, scratchRoot)) continue;
    const key = deriveLogicalProjectKeyFromSettings(
      {
        environmentId: project.environmentId,
        id: project.id,
        workspaceRoot: project.workspaceRoot,
        repositoryIdentity: project.repositoryIdentity ?? null,
      },
      DEFAULT_PROJECT_GROUPING,
    );
    const members = groups.get(key);
    if (members === undefined) groups.set(key, [project]);
    else members.push(project);
  }
  const rows = Array.from(groups, ([groupKey, members]): PickableProject => {
    const groupable = members.map((member) => ({
      ...member,
      repositoryIdentity: member.repositoryIdentity ?? null,
    }));
    const representative = selectGroupDefaultProject(groupable) ?? groupable[0]!;
    return {
      project: members.find((member) => member.id === representative.id) ?? members[0]!,
      label:
        members.length === 1
          ? representative.title
          : deriveProjectGroupLabel({ groupKey, representative, members: groupable }),
      members,
    };
  });
  const pinned = (row: PickableProject) => row.members.some((member) => member.pinned === true);
  return [...rows.filter(pinned), ...rows.filter((row) => !pinned(row))];
}

/** The draft moves to another environment: its first project, that environment's models. */
const environmentSwitch = (
  props: NewThreadProps,
  model: NewThreadModel,
  environmentId: EnvironmentId,
) => ({
  selectedEnvironmentId: environmentId,
  environmentModelOptions: null,
  selectedProjectId:
    pickableProjects(projectsIn(props, environmentId), null)[0]?.project.id ?? null,
  pickedModel: null,
  extraModels: [],
  refs: [],
  refsCwd: null,
  selectedBranch: null,
  picker: "none" as const,
  error: null,
  scratch: false,
  scratchRoot: null,
  previousWorktree: null,
  envMode: model.envMode === "previous" ? ("local" as const) : model.envMode,
});

const sessionOf = (model: NewThreadModel): DraftSession => ({
  environmentId: model.selectedEnvironmentId,
  projectId: model.selectedProjectId,
  scratch: model.scratch,
  pickedModel: model.pickedModel,
  extraModels: model.extraModels,
  interactionMode: model.interactionMode,
  runtimeMode: model.runtimeMode,
  envMode: model.envMode,
  selectedBranch: model.selectedBranch,
});

const modelOptionsOf = (model: NewThreadModel, props: NewThreadProps) =>
  model.selectedEnvironmentId === props.primaryEnvironmentId
    ? props.modelOptions
    : (model.environmentModelOptions ?? []);

/**
 * apps/web's resolveProjectDefaultProviderModelSelection (providerInstances.ts, not shared): the
 * first driver's healthy instance, its default instance first, then that instance's default model.
 */
function projectDefaultProviderSelection(
  providers: ReadonlyArray<ServerProvider>,
  settings: ServerSettings,
  projectId: ProjectId,
): ModelSelection | null {
  const entries = providers.map((provider) => ({
    provider,
    enabled: resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId),
    isDefault: provider.instanceId === defaultInstanceIdForDriver(provider.driver),
  }));
  const drivers = [...new Set(entries.map((entry) => entry.provider.driver))];
  const sorted = drivers.flatMap((driver) => {
    const bucket = entries.filter((entry) => entry.provider.driver === driver);
    return [...bucket.filter((entry) => entry.isDefault), ...bucket.filter((e) => !e.isDefault)];
  });
  const selectable = (entry: (typeof sorted)[number]) =>
    entry.enabled && entry.provider.availability !== "unavailable";
  const healthy = (entry: (typeof sorted)[number]) =>
    selectable(entry) &&
    (entry.provider.status === "ready" ||
      (entry.provider.status === "warning" &&
        (entry.provider.subProviders ?? []).some((sub) => sub.unavailableReason === undefined) &&
        entry.provider.models.some((model) =>
          (entry.provider.subProviders ?? []).some(
            (sub) => sub.unavailableReason === undefined && sub.name === model.subProvider,
          ),
        )));
  const pick = (list: ReadonlyArray<(typeof sorted)[number]>) =>
    list.find(healthy) ??
    list.find((entry) => selectable(entry) && entry.provider.status !== "error");
  const entry =
    pick(sorted.filter((candidate) => candidate.provider.driver === sorted[0]?.provider.driver)) ??
    pick(sorted);
  if (entry === undefined) return null;
  const models = entry.provider.models;
  const model =
    models.find((m) => m.isDefault && !m.isCustom)?.slug ??
    models.find((m) => !m.isCustom)?.slug ??
    models[0]?.slug ??
    DEFAULT_MODEL_BY_PROVIDER[entry.provider.driver];
  return model === undefined ? null : { instanceId: entry.provider.instanceId, model };
}

/** apps/web ChatView's draft model: the project's default selection, then the usage fallback. */
const serverDefaultModel = (
  config: ServerConfigValue,
  project: ProjectItem,
  now: number,
): ModelChoice | null => {
  const projectId = project.id;
  // The project shell's own selection, which apps/web passes as the legacy project fields.
  const legacy =
    project.defaultProvider && project.defaultModel
      ? {
          defaultModelSelection: {
            instanceId: project.defaultProvider,
            model: project.defaultModel,
          },
        }
      : null;
  const defaultSelection =
    resolveProjectSettings(config.settings, projectId, legacy).settings.defaultModelSelection ??
    projectDefaultProviderSelection(config.providers, config.settings, projectId);
  const { selection } = resolveNewThreadModelSelection({
    defaultSelection,
    fallbackSelection: config.settings.fallbackModelSelection,
    providers: config.providers,
    settings: config.settings,
    projectId,
    now,
  });
  return selection === null ? null : { provider: selection.instanceId, model: selection.model };
};

const choiceKey = (choice: ModelChoice) => modelKey(choice.provider, choice.model);

function resolveModel(model: NewThreadModel, props: NewThreadProps): ModelChoice | null {
  const project = projectOf(model, props);
  const options = modelOptionsOf(model, props);
  const keys = new Set(options.map(choiceKey));
  const offered = (choice: ModelChoice | null) =>
    choice !== null && keys.has(choiceKey(choice)) ? choice : null;
  const serverChoice =
    model.serverDefault !== null && model.serverDefault.projectId === project?.id
      ? model.serverDefault.model
      : null;
  const projectChoice =
    project?.defaultProvider && project.defaultModel
      ? { provider: project.defaultProvider, model: project.defaultModel }
      : null;
  const first = options[0];
  return (
    offered(model.pickedModel) ??
    serverChoice ??
    offered(projectChoice) ??
    (first ? { provider: first.provider, model: first.model } : null) ??
    projectChoice
  );
}

const currentRef = (model: NewThreadModel) => model.refs.find((ref) => ref.current)?.name ?? null;

const ENV_LABELS = { local: msg("Current checkout"), worktree: msg("New worktree") } as const;

// The project picker sits inside the sentence; translators place it with `{project}`.
const PROJECT_SLOT = "\uE000";

/** apps/web's composer context strip control. */
const STRIP_CONTROL =
  "relative inline-flex h-7 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-(--control-radius) border border-transparent px-1.75 text-sm font-normal text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64 data-popup-open:bg-accent data-popup-open:text-foreground sm:h-6 sm:text-xs [&_svg]:size-3 [&_svg]:shrink-0";

const RUNTIME_MODES_FOR_STRIP = compatibleRuntimeModes(undefined);

export const NewThreadViewNoDeps = Html.component({
  name: "NewThreadView",
  props: NewThreadProps,
  model: NewThreadModel,
  message: NewThreadMessage,
  events: NewThreadEvents,
  reads: { i18n: { owner: I18n, optional: true } },
}).make({
  init: ($) => {
    const draftId = $.props.draftId ?? null;
    const stored = draftId === null ? Option.none() : draftSessionStore(draftId).read();
    const initial = $.props.initialProject;
    const environmentId = initial?.environmentId ?? $.props.primaryEnvironmentId;
    const scratch = $.props.startWithoutProject === true;
    const project =
      scratch || initial === undefined
        ? undefined
        : projectsIn($.props, environmentId).find((p) => p.id === initial.projectId);
    const session: DraftSession = Option.getOrElse(stored, () => ({
      environmentId,
      // A project added a moment ago can reach the route before the shell lists it.
      projectId: project?.id ?? (scratch ? null : (initial?.projectId ?? null)),
      scratch,
      pickedModel: null,
      extraModels: [],
      interactionMode: "default" as const,
      runtimeMode: "full-access" as const,
      envMode: "local" as const,
      selectedBranch: $.props.initialBranch ?? null,
    }));
    const step = $.set({
      selectedEnvironmentId: session.environmentId,
      environmentModelOptions: null,
      selectedProjectId: session.projectId,
      pickedModel: session.pickedModel,
      serverDefault: null,
      extraModels: session.extraModels,
      interactionMode: session.interactionMode,
      runtimeMode: session.runtimeMode,
      envMode: session.envMode,
      refs: [],
      refsCwd: null,
      selectedBranch: session.selectedBranch,
      branchQuery: "",
      picker: "none",
      error: null,
      multipleModelsSupported: false,
      draftId,
      scratch: session.scratch,
      scratchRoot: null,
      previousWorktree: null,
      projectQuery: "",
      favicons: {},
    });
    if (draftId === null && $.props.draftRouting === true) {
      return step.run(MintDraft.make({ session }));
    }
    return session.scratch && session.projectId === null ? step.run(EnsureScratch.make({})) : step;
  },
  update: {
    SelectedEnvironment: ($, { environmentId }) => {
      if (environmentId === $.model.selectedEnvironmentId) return $.evolve({ picker: "none" });
      return $.evolve(environmentSwitch($.props, $.model, environmentId));
    },
    ReceivedEnvironmentModels: ($, { models }) =>
      $.model.selectedEnvironmentId === $.props.primaryEnvironmentId
        ? $.model
        : $.evolve({ environmentModelOptions: models }),
    ReceivedServerDefaultModel: ($, { projectId, model }) =>
      $.evolve({ serverDefault: model === null ? null : { projectId, model } }),
    ReceivedMultipleModelsSupport: ($, { supported }) =>
      supported === $.model.multipleModelsSupported
        ? $.model
        : $.evolve({
            multipleModelsSupported: supported,
            extraModels: (extras) => (supported ? extras : []),
          }),
    SelectedProject: ($, { projectId }) => {
      return $.evolve({
        selectedProjectId: projectId,
        refs: [],
        refsCwd: null,
        selectedBranch: null,
        picker: "none",
        projectQuery: "",
        error: null,
        scratch: false,
        previousWorktree: null,
        envMode: (mode) => (mode === "previous" ? "local" : mode),
      });
    },
    SelectedComposerModel: ($, { provider, model }) =>
      $.evolve({ pickedModel: { provider, model }, extraModels: [] }),
    SelectedComposerInteractionMode: ($, { interactionMode }) => $.evolve({ interactionMode }),
    SelectedComposerRuntimeMode: ($, { runtimeMode }) => $.evolve({ runtimeMode }),
    SelectedEnvMode: ($, { envMode }) => $.evolve({ envMode, picker: "none" }),
    // apps/web's ComposerModelPicker toggleModel: the first remaining model stays the primary.
    ToggledComposerModel: ($, { provider, model }) => {
      const key = modelKey(provider, model);
      const primary = resolveModel($.model, $.props);
      const choices = [...(primary ? [primary] : []), ...$.model.extraModels];
      const next = choices.some((choice) => choiceKey(choice) === key)
        ? choices.filter((choice) => choiceKey(choice) !== key)
        : [...choices, { provider, model }];
      const [first, ...rest] = next;
      return first === undefined ? $.model : $.evolve({ pickedModel: first, extraModels: rest });
    },
    RequestedOpenPicker: ($, { picker }) => $.evolve({ picker, branchQuery: "", projectQuery: "" }),
    RequestedClosePicker: ($) => $.evolve({ picker: "none", branchQuery: "", projectQuery: "" }),
    UpdatedBranchQuery: ($, { query }) => $.evolve({ branchQuery: query }),
    PickedBranch: ($, { branch }) =>
      $.evolve({ selectedBranch: branch, picker: "none", branchQuery: "" }),
    LoadedRefs: ($, { cwd, refs }) =>
      cwd === projectOf($.model, $.props)?.workspaceRoot
        ? $.evolve({ refs, refsCwd: cwd })
        : $.model,
    SubmittedComposerPrompt: (
      $,
      { text, attachments, modelOptions, threadMentions, background },
    ) => {
      const project = projectOf($.model, $.props);
      if (!project) return $.evolve({ error: msg("Choose a project above to start a thread") });
      const primary = resolveModel($.model, $.props);
      if (!primary) return $.evolve({ error: msg("No model to start.") });
      const branch = $.model.selectedBranch ?? currentRef($.model);
      const extras = $.model.extraModels;
      const previous = $.model.previousWorktree;
      // Several models each need their own checkout of the same base.
      const worktree = ($.model.envMode === "worktree" || extras.length > 0) && branch !== null;
      const workspace = worktree
        ? { type: "worktree" as const, baseRef: branch }
        : $.model.envMode === "previous" && previous !== null
          ? {
              type: "existing_worktree" as const,
              worktreePath: previous.worktreePath,
              ...(previous.branch === null ? {} : { branch: previous.branch }),
            }
          : {
              type: "root" as const,
              ...($.model.selectedBranch !== null && $.model.selectedBranch !== currentRef($.model)
                ? { branch: $.model.selectedBranch }
                : {}),
            };
      const base = {
        projectId: project.id,
        runtimeMode: $.model.runtimeMode,
        interactionMode: $.model.interactionMode,
        workspace,
        text,
        attachments,
        threadMentions,
      };
      return $.evolve({ error: null }).run(
        LaunchThreads.make({
          inputs: [
            { ...base, ...primary, modelOptions },
            ...extras.map((extra) => ({ ...base, ...extra, modelOptions: [] })),
          ],
          background,
        }),
      );
    },
    SucceededLaunchThread: ($, { threadId, background }) => {
      const thread = { environmentId: $.model.selectedEnvironmentId, threadId };
      const started = $.emit(NewThreadEvents.StartedThread({ thread }));
      const draftId = $.model.draftId;
      // The launched draft is done; its pickers carry over only to a background send's next draft.
      const cleared = draftId === null ? started : started.run(draftSessionStore(draftId).clear());
      if (!background) {
        return cleared.run(Router.push(AppRoute, threadRoute(thread)).pipe(Command.asNoop));
      }
      return $.props.draftRouting === true
        ? cleared.run(MintDraft.make({ session: sessionOf($.model) }))
        : cleared;
    },
    FailedLaunchThread: ($, { message }) => $.evolve({ error: message }),
    MintedDraft: ($, { draftId }) =>
      $.run(Router.replace(AppRoute, AppRoute.Draft({ params: { draftId } })).pipe(Command.asNoop)),
    ReceivedScratchRoot: ($, { root }) =>
      root === $.model.scratchRoot ? $.model : $.evolve({ scratchRoot: root }),
    PressedStartWithoutProject: ($) =>
      $.evolve({
        scratch: true,
        selectedProjectId: null,
        refs: [],
        refsCwd: null,
        selectedBranch: null,
        previousWorktree: null,
        envMode: "local",
        picker: "none",
        error: null,
      }).run(EnsureScratch.make({})),
    SucceededEnsureScratch: ($, { projectId }) =>
      $.model.scratch ? $.evolve({ selectedProjectId: projectId }) : $.model,
    ReceivedPreviousWorktree: ($, { projectId, seed }) =>
      projectId !== projectOf($.model, $.props)?.id
        ? $.model
        : $.evolve({
            previousWorktree: seed,
            envMode: (mode) => (mode === "previous" && seed === null ? "local" : mode),
          }),
    UpdatedProjectQuery: ($, { query }) => $.evolve({ projectQuery: query }),
    PressedAddProject: ($) =>
      $.evolve({ picker: "none", projectQuery: "" }).emit(NewThreadEvents.RequestedAddProject()),
    ReceivedFavicons: ($, { favicons }) => $.evolve({ favicons }),
    // The composer's chords for the draft's strip, as apps/web's composerShortcutCommands.
    PressedComposerCommand: ($, { command }) => {
      const environments = $.props.environments ?? [];
      switch (command) {
        case "composer.workspace":
          return $.model.refs.length > 0 && projectOf($.model, $.props) !== undefined
            ? $.evolve({ picker: "workspace" })
            : $.model;
        case "composer.branch":
          return $.model.refs.length > 0 && projectOf($.model, $.props) !== undefined
            ? $.evolve({ picker: "branch", branchQuery: "" })
            : $.model;
        case "composer.previousWorktree":
          return $.model.previousWorktree === null
            ? $.model
            : $.evolve({ envMode: "previous", picker: "none" });
        case "composer.host":
          return environments.length > 1 ? $.evolve({ picker: "environment" }) : $.model;
        case "composer.cycleHost": {
          if (environments.length < 2) return $.model;
          const index = environments.findIndex(
            (env) => env.environmentId === $.model.selectedEnvironmentId,
          );
          const next = environments[(index + 1) % environments.length];
          return next === undefined
            ? $.model
            : $.evolve(environmentSwitch($.props, $.model, next.environmentId));
        }
        default:
          return $.model;
      }
    },
  },
  subscriptions: ({ model, props }) => [
    // Refs follow the selected project's checkout; projects can arrive after the view mounts.
    projectOf(model, props) !== undefined &&
      Subscription.make("refs", projectOf(model, props)?.workspaceRoot ?? "", (cwd) =>
        Stream.fromEffect(
          Effect.gen(function* () {
            const refs = yield* Effect.flatMap(ComposerApi.ComposerApi, (api) =>
              api.listDraftRefs(cwd),
            );
            if (refs.length > 0) return NewThreadMessage.LoadedRefs({ cwd, refs: [...refs] });
            // Not a repository, or a host whose ComposerApi lists none (play tests): plain refs.
            const plain = yield* Effect.flatMap(Effect.service(T3Server.T3Server), (server) =>
              server.listVcsRefs(cwd),
            ).pipe(Effect.orElseSucceed(() => []));
            return NewThreadMessage.LoadedRefs({
              cwd,
              refs: plain.map((ref) => ({ ...ref, worktreePath: null })),
            });
          }),
        ),
      ),
    projectOf(model, props) !== undefined &&
      Subscription.make(
        "previous-worktree",
        [model.selectedEnvironmentId, projectOf(model, props)?.id ?? ""],
        () => {
          const projectId = projectOf(model, props)?.id;
          return projectId === undefined
            ? Stream.empty
            : Stream.unwrap(
                Effect.map(ComposerApi.ComposerApi, (api) =>
                  api
                    .previousWorktree(projectId)
                    .pipe(
                      Stream.map((seed) =>
                        NewThreadMessage.ReceivedPreviousWorktree({ projectId, seed }),
                      ),
                    ),
                ),
              );
        },
      ),
    Subscription.make(
      `scratch-root:${model.selectedEnvironmentId}`,
      Stream.unwrap(
        Effect.map(ServerConfig.ServerConfig, (server) =>
          server.config.pipe(
            ServerConfig.selectConfig(["scratchWorkspaceRoot"], (config) =>
              NewThreadMessage.ReceivedScratchRoot({ root: config.scratchWorkspaceRoot ?? null }),
            ),
            Stream.catch(() => Stream.empty),
          ),
        ),
      ),
    ),
    // Project icons for the picker rows and the heading.
    Subscription.make(
      "favicons",
      projectsIn(props, model.selectedEnvironmentId).map((p) => `${p.id}:${p.workspaceRoot}`),
      () =>
        Stream.unwrap(
          // Optional: hosts without the favicon service (play tests) show monograms.
          Effect.map(Effect.serviceOption(ProjectFavicons.ProjectFavicons), (service) =>
            Option.match(service, {
              onNone: () => Stream.empty,
              onSome: (favicons) =>
                favicons
                  .stream(
                    projectsIn(props, model.selectedEnvironmentId).map((p) => ({
                      id: p.id,
                      environmentId: p.environmentId,
                      cwd: p.workspaceRoot,
                      faviconPath: p.faviconPath ?? null,
                    })),
                  )
                  .pipe(
                    Stream.map((found) => NewThreadMessage.ReceivedFavicons({ favicons: found })),
                  ),
            }),
          ),
        ),
    ),
    // A draft session keeps its pickers: each change is written under its id.
    model.draftId !== null &&
      Subscription.make(`session:${model.draftId}`, JSON.stringify(sessionOf(model)), () => {
        const draftId = model.draftId;
        const session = sessionOf(model);
        return draftId === null
          ? Stream.empty
          : Stream.fromEffect(draftSessionStore(draftId).set(session)).pipe(Stream.drain);
      }),
    projectOf(model, props) !== undefined &&
      Subscription.make(
        "server-default-model",
        [model.selectedEnvironmentId, projectOf(model, props)?.id ?? ""],
        () => {
          const project = projectOf(model, props);
          return project === undefined
            ? Stream.empty
            : Stream.unwrap(
                Effect.map(ServerConfig.ServerConfig, (server) =>
                  server.config.pipe(
                    Stream.mapEffect((config) =>
                      Effect.map(Clock.currentTimeMillis, (now) =>
                        NewThreadMessage.ReceivedServerDefaultModel({
                          projectId: project.id,
                          model: serverDefaultModel(config, project, now),
                        }),
                      ),
                    ),
                    Stream.catch(() => Stream.empty),
                  ),
                ),
              );
        },
      ),
    Subscription.make(
      `catalog:${model.selectedEnvironmentId}`,
      Stream.unwrap(
        Effect.map(ComposerApi.ComposerApi, (api) =>
          api.catalog.pipe(
            Stream.map(({ multipleModelsSupported }) =>
              NewThreadMessage.ReceivedMultipleModelsSupport({
                supported: multipleModelsSupported,
              }),
            ),
            Stream.catch(() => Stream.empty),
          ),
        ),
      ),
    ),
    // Runs against the selected environment's services (see the keyed provide below).
    model.selectedEnvironmentId !== props.primaryEnvironmentId &&
      Subscription.make(
        `models:${model.selectedEnvironmentId}`,
        Stream.unwrap(
          Effect.map(Effect.service(T3Server.T3Server), (server) =>
            server.configStream.pipe(
              Stream.map(({ models }) =>
                NewThreadMessage.ReceivedEnvironmentModels({ models: [...models] }),
              ),
              Stream.catch(() => Stream.empty),
            ),
          ),
        ),
      ),
  ],
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n?.locale);
    const project = projectOf(model, h.props);
    const modelOptions = modelOptionsOf(model, h.props);
    const projects = projectsIn(h.props, model.selectedEnvironmentId);
    const environments = labelledEnvironments(h.props.environments ?? []);
    const environment =
      environments.find((env) => env.environmentId === model.selectedEnvironmentId) ??
      environments[0];
    const resolved = resolveModel(model, h.props);
    // With no model to offer, the composer still needs a provider; nothing can be sent.
    const provider = resolved?.provider ?? DEV_REPLAY_PROVIDER;
    const modelSlug = resolved?.model ?? "";
    const primaryKey = modelKey(provider, modelSlug);
    const launching = h.isRunning(LaunchThreads);
    const branch = model.selectedBranch ?? currentRef(model);
    const isRepo = model.refsCwd !== null && model.refs.length > 0;
    const branchMatches = model.refs
      .filter((ref) => !ref.isRemote)
      .filter((ref) => ref.name.toLowerCase().includes(model.branchQuery.trim().toLowerCase()));
    const envMode = model.extraModels.length > 0 ? "worktree" : model.envMode;
    const pickerEvents = (picker: typeof model.picker) => ({
      onOpen: () => NewThreadMessage.RequestedOpenPicker({ picker }),
      onClose: () => NewThreadMessage.RequestedClosePicker(),
    });

    const rows = pickableProjects(projects, model.scratchRoot);
    const scratchDraft =
      model.scratch || (project !== undefined && isScratch(project, model.scratchRoot));
    const projectLabel = (target: ProjectItem) =>
      rows.find((row) => row.members.some((member) => member.id === target.id))?.label ??
      target.title;
    const projectQuery = model.projectQuery.trim().toLowerCase();
    const rowMatches =
      projectQuery.length === 0
        ? rows
        : rows.filter((row) => row.label.toLowerCase().includes(projectQuery));
    const avatar = (target: ProjectItem) =>
      ProjectAvatar(h, {
        title: target.title,
        icon: target.icon ?? null,
        faviconUrl: model.favicons[target.id] ?? null,
      });

    const projectPicker = Popover.Root(h, {
      key: "project",
      props: { open: model.picker === "project", side: "bottom", align: "center" },
      onEmit: Popover.events(h, pickerEvents("project")),
      view: (popover) =>
        h.span.class("inline-flex min-w-0 max-w-full").children(
          popover
            .trigger({ element: h.button.attr("type", "button") })
            .attr(
              "aria-label",
              m(
                msg("Project: {project}", {
                  project: project ? projectLabel(project) : m(msg("No project")),
                }),
              ),
            )
            .attr("data-draft-project-trigger", "")
            .class(
              "inline-flex min-w-0 max-w-full shrink-0 cursor-pointer items-center gap-1 align-baseline font-medium text-foreground decoration-from-font underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring data-popup-open:underline",
            )
            .children(
              h.span
                .class("block min-w-0 truncate text-left")
                .children(
                  project && !scratchDraft ? projectLabel(project) : m(msg("Choose a project")),
                ),
            ),
          Popover.Content(h, popover, {
            padding: "none",
            popupClass: "w-64",
            children: [
              h.div.class("border-b border-border p-1.5").children(
                Input(h, {
                  value: model.projectQuery,
                  size: "sm",
                  onUpdate: (query) => NewThreadMessage.UpdatedProjectQuery({ query }),
                })
                  .attr("type", "search")
                  .attr("aria-label", m(msg("Search projects")))
                  .attr("placeholder", m(msg("Search projects...")))
                  .attr("autofocus", ""),
              ),
              h.div
                .attr("role", "listbox")
                .attr("aria-label", m(msg("Projects")))
                .class("flex max-h-64 flex-col overflow-y-auto p-1")
                .children(
                  rowMatches.length === 0 && projectQuery.length > 0
                    ? h.div
                        .class("px-2 py-1.5 text-xs text-muted-foreground")
                        .children(m(msg("No matching projects.")))
                    : rowMatches.map((row) =>
                        Button(h, {
                          variant: "ghost",
                          size: "sm",
                          onPress: NewThreadMessage.SelectedProject({ projectId: row.project.id }),
                        })
                          .key(row.project.id)
                          .attr("role", "option")
                          .attr(
                            "aria-selected",
                            row.members.some((member) => member.id === project?.id)
                              ? "true"
                              : "false",
                          )
                          .attr("aria-label", row.label)
                          .class(
                            "w-full justify-start gap-2 font-normal",
                            row.members.some((member) => member.id === project?.id)
                              ? "bg-accent"
                              : "",
                          )
                          .children(
                            avatar(row.project),
                            h.span.class("truncate").children(row.label),
                          ),
                      ),
                  projectQuery.length === 0 &&
                    Button(h, {
                      variant: "ghost",
                      size: "sm",
                      onPress: NewThreadMessage.PressedAddProject(),
                    })
                      .key("add-project")
                      .attr("role", "option")
                      .class("w-full justify-start gap-2 font-normal")
                      .children(
                        LucideIcon(h, FolderPlus, { size: 14 }),
                        h.span.children(m(msg("Add project"))),
                      ),
                ),
            ],
          }),
        ),
    });

    const environmentPicker =
      environments.length > 1 &&
      environment !== undefined &&
      Menu.Root(h, {
        key: "environment",
        props: {
          open: model.picker === "environment",
          side: "bottom",
          align: "start",
          items: environments.map((env) => ({
            value: env.environmentId,
            label: env.label,
            checked: env.environmentId === environment.environmentId,
          })),
        },
        onEmit: Menu.events(h, {
          ...pickerEvents("environment"),
          onPick: (value) => {
            const picked = environments.find((env) => env.environmentId === value);
            return picked === undefined
              ? undefined
              : NewThreadMessage.SelectedEnvironment({ environmentId: picked.environmentId });
          },
        }),
        view: (menu) =>
          h.span.class("inline-flex").children(
            menu
              .trigger({ element: h.button.attr("type", "button") })
              .attr(
                "aria-label",
                m(msg("Environment: {environment}", { environment: environment.label })),
              )
              .class(STRIP_CONTROL)
              .children(
                LucideIcon(h, Laptop, { size: 12 }),
                h.span.class("max-w-[240px] truncate").children(environment.label),
              ),
            Menu.Popup(h, menu)
              .attr("aria-label", m(msg("Environment")))
              .class("w-56")
              .children(
                menu.radioGroup(h.div).children(
                  environments.map((env) =>
                    Menu.RadioItem(h, menu, {
                      value: env.environmentId,
                      closeOnClick: true,
                    })
                      .key(env.environmentId)
                      .attr("aria-label", env.label)
                      .children(h.span.class("col-start-2 truncate").children(env.label)),
                  ),
                ),
              ),
          ),
      });

    const previous = model.previousWorktree;
    const workspaceModes: ReadonlyArray<EnvMode> =
      previous === null ? ["local", "worktree"] : ["local", "worktree", "previous"];
    // apps/web's resolveLockedWorkspaceLabel: a reused worktree shows by its folder name.
    const workspaceLabel = (mode: EnvMode) =>
      mode === "previous"
        ? (previous?.worktreePath.split(/[\\/]/).findLast(Boolean) ?? m(msg("Worktree")))
        : m(ENV_LABELS[mode]);
    const workspaceMenu = Menu.Root(h, {
      key: "workspace",
      props: {
        open: model.picker === "workspace",
        side: "bottom",
        align: "start",
        items: workspaceModes.map((mode) => ({
          value: mode,
          label:
            mode === "previous" && previous !== null
              ? previous.branch
                ? m(msg("Previous worktree ({branch})", { branch: previous.branch }))
                : m(msg("Previous worktree"))
              : workspaceLabel(mode),
          checked: envMode === mode,
        })),
      },
      onEmit: Menu.events(h, {
        ...pickerEvents("workspace"),
        onPick: (value) =>
          NewThreadMessage.SelectedEnvMode({
            envMode: value === "worktree" || value === "previous" ? value : "local",
          }),
      }),
      view: (menu) =>
        h.span.class("inline-flex").children(
          menu
            .trigger({ element: h.button.attr("type", "button") })
            .attr("disabled", model.extraModels.length > 0 ? "" : undefined)
            .class(STRIP_CONTROL, "min-w-0 shrink")
            .attr(
              "aria-label",
              m(msg("Workspace: {workspace}", { workspace: workspaceLabel(envMode) })),
            )
            .attr(
              "title",
              model.extraModels.length > 0
                ? m(msg("Each model starts in its own worktree."))
                : m(msg("Workspace")),
            )
            .children(
              LucideIcon(h, envMode === "local" ? Folder : FolderGit2, { size: 12 }),
              h.span.class("max-w-[240px] truncate").children(workspaceLabel(envMode)),
            ),
          Menu.Popup(h, menu)
            .attr("aria-label", m(msg("Workspace")))
            .class(previous === null ? "" : "w-[min(21rem,calc(100vw-2rem))]")
            .children(
              menu.radioGroup(h.div).children(
                workspaceModes.map((mode) =>
                  mode === "previous" && previous !== null
                    ? Menu.RadioItem(h, menu, { value: mode, closeOnClick: true })
                        .key(mode)
                        .attr("aria-label", m(msg("Previous worktree")))
                        .children(
                          // apps/web's PreviousWorktreeItemContent.
                          h.span
                            .class("col-start-2 flex min-w-0 items-start gap-1.5")
                            .children(
                              h.span
                                .class("mt-1 inline-flex")
                                .children(LucideIcon(h, History, { size: 12 })),
                              h.span
                                .class("flex min-w-0 flex-col")
                                .children(
                                  h.span.children(m(msg("Previous worktree"))),
                                  previous.branch &&
                                    h.span
                                      .class("truncate text-xs text-muted-foreground")
                                      .children(previous.branch),
                                ),
                            ),
                        )
                    : Menu.RadioItem(h, menu, { value: mode, closeOnClick: true })
                        .key(mode)
                        .attr("aria-label", workspaceLabel(mode))
                        .children(h.span.class("col-start-2").children(workspaceLabel(mode))),
                ),
              ),
            ),
        ),
    });

    const branchPicker = Popover.Root(h, {
      key: "branch",
      props: { open: model.picker === "branch", side: "bottom", align: "start" },
      onEmit: Popover.events(h, pickerEvents("branch")),
      view: (popover) =>
        h.span.class("inline-flex").children(
          popover
            .trigger({ element: h.button.attr("type", "button") })
            .attr("aria-label", m(msg("Branch: {branch}", { branch: branch ?? "HEAD" })))
            .class(STRIP_CONTROL, "min-w-0")
            .children(
              LucideIcon(h, GitBranch, { size: 12 }),
              h.span
                .class("max-w-[240px] truncate")
                .children(
                  envMode === "worktree"
                    ? m(msg("From {branch}", { branch: branch ?? "HEAD" }))
                    : (branch ?? "HEAD"),
                ),
            ),
          Popover.Content(h, popover, {
            padding: "none",
            popupClass: "w-72",
            children: [
              h.div.class("border-b border-border p-1.5").children(
                Input(h, {
                  value: model.branchQuery,
                  size: "sm",
                  onUpdate: (query) => NewThreadMessage.UpdatedBranchQuery({ query }),
                })
                  .attr("type", "search")
                  .attr("aria-label", m(msg("Search branches")))
                  .attr("placeholder", m(msg("Search branches")))
                  .attr("autofocus", ""),
              ),
              h.div.class("flex max-h-56 flex-col overflow-y-auto p-1").children(
                branchMatches.length === 0
                  ? h.div
                      .class("px-2 py-1.5 text-xs text-muted-foreground")
                      .children(m(msg("No matching branches.")))
                  : branchMatches.map((ref) =>
                      Button(h, {
                        variant: "ghost",
                        size: "sm",
                        onPress: NewThreadMessage.PickedBranch({ branch: ref.name }),
                      })
                        .key(ref.name)
                        .class(
                          "w-full justify-start font-normal",
                          ref.name === branch ? "bg-accent" : "",
                        )
                        .children(
                          h.span.class("truncate").children(ref.name),
                          ref.current
                            ? h.span.class("ms-auto text-xs text-muted-foreground").children(
                                m(
                                  msg("current", {
                                    $context: "git ref badge, the checked-out branch",
                                  }),
                                ),
                              )
                            : ref.worktreePath !== null &&
                                ref.worktreePath !== project?.workspaceRoot &&
                                h.span.class("ms-auto text-xs text-muted-foreground").children(
                                  m(
                                    msg("worktree", {
                                      $context: "git ref badge, checked out in another worktree",
                                    }),
                                  ),
                                ),
                        ),
                    ),
              ),
            ],
          }),
        ),
    });

    const runtimeModes = RUNTIME_MODES_FOR_STRIP;
    const permissionsMenu = Menu.Root(h, {
      key: "permissions",
      props: {
        open: model.picker === "permissions",
        side: "bottom",
        align: "end",
        items: permissionItems(m, runtimeModes, model.runtimeMode),
      },
      onEmit: Menu.events(h, {
        ...pickerEvents("permissions"),
        onPick: (value) =>
          isRuntimeModeValue(value)
            ? NewThreadMessage.SelectedComposerRuntimeMode({ runtimeMode: value })
            : undefined,
      }),
      view: (menu) =>
        h.span.class("inline-flex").children(
          menu
            .trigger({ element: h.button.attr("type", "button") })
            .attr(
              "aria-label",
              m(
                msg("Permissions: {mode}", {
                  mode: m(RUNTIME_MODE_CONFIG[model.runtimeMode].label),
                }),
              ),
            )
            .class(STRIP_CONTROL)
            .children(
              RuntimeModeIcon(h, model.runtimeMode, 12),
              h.span.children(m(RUNTIME_MODE_CONFIG[model.runtimeMode].label)),
            ),
          Menu.Popup(h, menu).children(
            PermissionsSection(h, menu, { m, mode: model.runtimeMode, modes: runtimeModes }),
          ),
        ),
    });

    return h.section
      .class(
        "relative flex min-h-0 flex-1 flex-col items-center justify-center bg-background px-4 py-10 text-foreground",
      )
      .children(
        // apps/web shows the draft's details card: the folder's workspace, git and scripts.
        project &&
          !scratchDraft &&
          h.div
            .key("details")
            .class("hidden xl:block")
            .children(
              ThreadDetailsCard(h, {
                key: `details:${model.selectedEnvironmentId}:${project.workspaceRoot}`,
                props: {
                  threadId: null,
                  environmentId: model.selectedEnvironmentId,
                  cwd: project.workspaceRoot,
                  environmentLabel: environment?.label ?? m(msg("Local")),
                  scripts: project.scripts ?? [],
                  belowFind: false,
                  branch: model.selectedBranch,
                  worktreePath: null,
                },
              }),
            ),
        // apps/web's draft hero: the composer is centred and the heading sits above it.
        h.div.class("relative w-full max-w-[calc(46rem+2.5rem)]").children(
          h.div
            .class("absolute inset-x-0 bottom-full flex flex-col items-center px-5 pb-2")
            .children(
              h.h1
                .class(
                  "flex w-full flex-wrap items-baseline justify-center gap-2 text-center text-2xl font-normal tracking-tight text-foreground sm:text-3xl",
                )
                .children(
                  scratchDraft
                    ? h.span.children(m(msg("What should we work on?")))
                    : project
                      ? (() => {
                          const [before = "", after = ""] = m(
                            msg("What should we build in {project}?", { project: PROJECT_SLOT }),
                          ).split(PROJECT_SLOT);
                          return [
                            before.trim().length > 0 &&
                              h.span.key("before").children(before.trim()),
                            h.span
                              .key("project")
                              .class("flex min-w-0 max-w-full items-baseline justify-center")
                              .children(
                                projectPicker,
                                after.length > 0 &&
                                  h.span.class("shrink-0 whitespace-pre").children(after.trimEnd()),
                              ),
                          ];
                        })()
                      : h.span.children(m(msg("Add a project to start"))),
                ),
              // apps/web's DraftHeroHeadline: the scratch draft names its picker below the
              // heading; a project draft offers to start without one.
              model.scratchRoot !== null &&
                h.p.class("mt-2 flex h-6 w-full items-center justify-center text-sm").children(
                  scratchDraft
                    ? projectPicker
                    : InlineButton(h, {
                        tone: "muted",
                        onPress: NewThreadMessage.PressedStartWithoutProject(),
                      }).children(m(msg("or start without a project"))),
                ),
              model.error &&
                Alert(h, { variant: "error", size: "sm" })
                  .class("mt-2 w-full")
                  .children(m(model.error)),
            ),
          Composer(h, {
            key:
              model.draftId === null
                ? `new:${model.selectedEnvironmentId}:${project?.id ?? "none"}`
                : draftComposerKey(model.draftId),
            props: {
              cwd: project?.workspaceRoot ?? "",
              isRunning: false,
              isSending: launching,
              provider,
              model: modelSlug,
              interactionMode: model.interactionMode,
              runtimeMode: model.runtimeMode,
              permissionsInStrip: true,
              modelOptions,
              ...(model.multipleModelsSupported && isRepo
                ? { selectedModels: [primaryKey, ...model.extraModels.map(choiceKey)] }
                : {}),
              environmentId: model.selectedEnvironmentId,
              draftKey:
                model.draftId === null
                  ? `new:${project ? projectKey(projectRefOf(project)) : "none"}`
                  : draftComposerKey(model.draftId),
              autoFocus: true,
              ...(project ? { projectId: project.id } : {}),
              ...(project
                ? {}
                : {
                    sendDisabledReason: msg("Choose a project above to start a thread"),
                    placeholder: msg("Choose a project above to start a thread"),
                  }),
            },
            onEmit: (event) => {
              switch (event._tag) {
                case "SubmittedPrompt":
                  return NewThreadMessage.SubmittedComposerPrompt({
                    text: event.text,
                    attachments: [...(event.attachments ?? [])],
                    modelOptions: [...(event.modelOptions ?? [])],
                    threadMentions: [...(event.threadMentions ?? [])],
                    background: event.background === true,
                  });
                case "PressedCommand":
                  return NewThreadMessage.PressedComposerCommand({ command: event.command });
                case "SelectedModel":
                  return NewThreadMessage.SelectedComposerModel({
                    provider: event.provider,
                    model: event.model,
                  });
                case "ToggledModelSelection":
                  return NewThreadMessage.ToggledComposerModel({
                    provider: event.provider,
                    model: event.model,
                  });
                case "SelectedInteractionMode":
                  return NewThreadMessage.SelectedComposerInteractionMode({
                    interactionMode: event.interactionMode,
                  });
                case "SelectedRuntimeMode":
                  return NewThreadMessage.SelectedComposerRuntimeMode({
                    runtimeMode: event.runtimeMode,
                  });
                case "RequestedStop":
                  return undefined;
              }
            },
          }),
          (project || environmentPicker) &&
            h.div.class("-mt-5 px-5").children(
              h.div
                .attr("data-slot", "composer-context-strip")
                .class(
                  "surface-glass relative flex w-full items-center gap-1 overflow-x-clip px-2 pt-2 text-xs font-normal text-muted-foreground",
                )
                .children(
                  environmentPicker,
                  !project
                    ? null
                    : isRepo
                      ? workspaceMenu
                      : h.span
                          .class(STRIP_CONTROL, "pointer-events-none")
                          .children(LucideIcon(h, Folder, { size: 12 }), m(ENV_LABELS.local)),
                  h.div
                    .class("ml-auto flex min-w-0 items-center justify-end gap-1")
                    .children(
                      project && isRepo && envMode !== "previous" && branchPicker,
                      project && permissionsMenu,
                    ),
                ),
            ),
        ),
      );
  },
});

/** Commands, the composer and its pickers run against the selected environment. */
export const NewThreadView = Component.provide(NewThreadViewNoDeps, {
  key: (_props, model) => model.selectedEnvironmentId,
  layer: (environmentId: EnvironmentId) =>
    Layer.mergeAll(LaunchThreads.layer, EnsureScratch.layer, MintDraft.layer).pipe(
      Layer.provideMerge(EnvironmentServices.environmentLayer(environmentId)),
    ),
});
