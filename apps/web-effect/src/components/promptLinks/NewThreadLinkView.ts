import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  getAddProjectInitialQuery,
  getCloneDestinationPath,
  getCloneDirectoryName,
  getCloneDirectoryPath,
} from "@t3tools/client-runtime/operations/projects";
import {
  findPromptLinkProjects,
  findPromptLinkPullRequestThread,
  parseNewThreadLink,
  resolvePromptLinkModelSelection,
} from "@t3tools/client-runtime/prompt-links";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type NewThreadLink,
  type PromptLinkRepository,
  promptLinkRepositoryName,
} from "@t3tools/shared/promptLinks";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Router from "effect/ui/Router";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg, part, plural } from "gt-i18n";
import type { M as Messages } from "gt-i18n";

import { ModelChoice, RuntimeModeValue } from "../../domain/composer/composerSchemas.ts";
import { localeOf, messagesFor } from "../../i18n/messages.ts";
import { writeSession } from "../composer/composerDraftFile.ts";
import { ProjectItem, ThreadItem } from "../../model.ts";
import { AppRoute, DraftId, threadRoute } from "../../routes.ts";
import * as ComposerApi from "../../services/ComposerApi.ts";
import { ServerConfig } from "../../services/ServerConfig.ts";
import * as SidebarApi from "../../services/SidebarApi.ts";
import * as SourceControlApi from "../../services/SourceControlApi.ts";
import { Button, Toast } from "../../ui/index.ts";
import { makeInEnvironment } from "../palette/paletteEnvironment.ts";
import { hasPendingKeys } from "../composer/pendingKeys.ts";
import { linkPage } from "./linkPage.ts";

// NewThreadView's draft session, which that lazy page owns; the link writes one for it to open.
const DraftSession = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: Schema.NullOr(ProjectId),
  scratch: Schema.Boolean,
  pickedModel: Schema.NullOr(ModelChoice),
  extraModels: Schema.Array(ModelChoice),
  interactionMode: Schema.Literals(["default", "plan"]),
  runtimeMode: RuntimeModeValue,
  /** Null follows the workspace default, as apps/web's link draft. */
  envMode: Schema.Null,
  selectedBranch: Schema.NullOr(Schema.String),
});
const draftSessionStore = (draftId: DraftId) => ({
  set: (session: typeof DraftSession.Type) =>
    Effect.sync(() => void writeSession(draftId, session)),
});
const draftComposerKey = (draftId: DraftId) => `draft:${draftId}`;

export const NewThreadLinkProps = Schema.Struct({
  /** The link's query string, as `parseNewThreadLink` reads it. */
  search: Schema.String,
  /** Every environment's shell has arrived; the link waits for it before deciding. */
  ready: Schema.Boolean,
  projects: Schema.Array(ProjectItem),
  threads: Schema.Array(ThreadItem),
  scratchEnvironmentId: Schema.NullOr(EnvironmentId),
  /** The connected environments that can clone: each has a folder for new projects. */
  cloneEnvironmentIds: Schema.Array(EnvironmentId),
  /** Projects whose machine has no provider that can start a thread, and where theirs open. */
  providerFallbacks: Schema.Array(Schema.Struct({ from: ScopedProjectRef, to: ScopedProjectRef })),
  /** Each environment's first model, for a thread whose project names none, as App's checkout. */
  fallbackModels: Schema.Array(
    Schema.Struct({
      environmentId: EnvironmentId,
      provider: ProviderInstanceId,
      model: Schema.String,
    }),
  ),
  /**
   * The UI language. A prop, not `reads: { i18n }`: the first decision's Command can answer
   * before this lazy page's reads are bound, and its update would then crash.
   */
  locale: Schema.String,
});
export type NewThreadLinkProps = typeof NewThreadLinkProps.Type;

const Repository = Schema.Struct({ host: Schema.String, path: Schema.String, url: Schema.String });
const ModelNote = Schema.Literals(["missing-provider", "missing-model"]);
type ModelNote = typeof ModelNote.Type;

const Stage = Schema.Literals([
  "opening",
  "missing-repository",
  "replace-draft",
  "no-scratch",
  "no-clone",
  "clone-pending",
  "pull-request-checkout",
]);

const NewThreadLinkModel = Schema.Struct({
  stage: Stage,
  repository: Schema.NullOr(Repository),
  /** The pull request's thread whose composer already holds another draft. */
  thread: Schema.NullOr(ScopedThreadRef),
  /** The project a pull request link checks out into, once the user agrees. */
  checkoutProject: Schema.NullOr(ProjectItem),
  /** Why the last checkout failed. */
  checkoutError: Schema.NullOr(Schema.String),
});
type NewThreadLinkModel = typeof NewThreadLinkModel.Type;

export const NewThreadLinkMessage = UiSchema.TaggedEnum({
  PressedClone: {},
  PressedUseWithoutProject: {},
  PressedReplaceDraft: {},
  PressedKeepDraft: {},
  OpenedDraft: { draftId: DraftId, modelNote: Schema.NullOr(ModelNote) },
  FoundPullRequestThread: { thread: ScopedThreadRef },
  MissedPullRequestThread: {},
  FoundThreadDraft: { thread: ScopedThreadRef },
  PlacedThreadPrompt: { thread: ScopedThreadRef },
  StartedClone: { environmentId: EnvironmentId, projectId: ProjectId },
  FailedClone: { message: Schema.String },
  MissedCloneRoot: {},
  PressedCheckOut: {},
  CheckedOutPullRequest: { thread: ScopedThreadRef },
  FailedCheckout: { message: Schema.String },
});
type NewThreadLinkMessage = typeof NewThreadLinkMessage.Type;

/**
 * Writes a draft session with the linked prompt in its composer and the requested model picked,
 * so `/draft/<id>` opens as apps/web's `openDraft` leaves its composer.
 */
class OpenLinkDraft extends Command.Service<OpenLinkDraft>()("t3/PromptLinkOpenDraft", {
  args: {
    environmentId: EnvironmentId,
    projectId: Schema.NullOr(ProjectId),
    prompt: Schema.String,
    provider: Schema.NullOr(Schema.String),
    model: Schema.NullOr(Schema.String),
  },
  success: NewThreadLinkMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const composer = yield* ComposerApi.ComposerApi;
      const inEnvironment = yield* makeInEnvironment;
      const providersOf = (environmentId: EnvironmentId) =>
        inEnvironment(
          environmentId,
          Effect.flatMap(ServerConfig, (service) => Stream.runHead(service.config)),
        ).pipe(
          Effect.map((config) =>
            Option.match(config, { onNone: () => [], onSome: (c) => c.providers }),
          ),
        );
      return ({ environmentId, projectId, prompt, provider, model }) =>
        Effect.gen(function* () {
          const resolved =
            provider === null
              ? null
              : resolvePromptLinkModelSelection(yield* providersOf(environmentId), {
                  provider,
                  model,
                });
          const modelNote: ModelNote | null =
            provider === null
              ? null
              : resolved === null
                ? "missing-provider"
                : resolved.exact
                  ? null
                  : "missing-model";
          const draftId = DraftId.make(SecureRandom.uuidV4Unsafe());
          yield* draftSessionStore(draftId).set({
            environmentId,
            projectId,
            scratch: projectId === null,
            pickedModel:
              resolved === null
                ? null
                : { provider: resolved.selection.instanceId, model: resolved.selection.model },
            extraModels: [],
            interactionMode: "default",
            runtimeMode: "full-access",
            envMode: null,
            selectedBranch: null,
          });
          yield* composer.saveDraft(draftComposerKey(draftId), { text: prompt, attachments: [] });
          return NewThreadLinkMessage.OpenedDraft({ draftId, modelNote });
        });
    }),
  );
}

/**
 * Puts the prompt in a thread's composer, unless it holds another draft: then the page asks
 * first, where apps/web's toast does.
 */
class PlaceThreadPrompt extends Command.Service<PlaceThreadPrompt>()("t3/PromptLinkPlaceThread", {
  args: { thread: ScopedThreadRef, prompt: Schema.String, replace: Schema.Boolean },
  success: NewThreadLinkMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const composer = yield* ComposerApi.ComposerApi;
      return ({ thread, prompt, replace }) =>
        Effect.gen(function* () {
          const key = threadKey(thread);
          const draft = Option.getOrNull(yield* composer.loadDraft(key));
          const existing = draft?.text ?? "";
          // apps/web asks before replacing files too, an image-only draft included, and pasted
          // keys not yet secured.
          const files = (draft?.attachments.length ?? 0) + (draft?.files?.length ?? 0);
          const registry = Option.getOrNull(yield* Effect.serviceOption(AtomRegistry.AtomRegistry));
          const pendingKeys = registry !== null && hasPendingKeys(registry, key);
          if (
            !replace &&
            ((existing.trim().length > 0 && existing !== prompt) || files > 0 || pendingKeys)
          ) {
            return NewThreadLinkMessage.FoundThreadDraft({ thread });
          }
          yield* composer.saveDraft(key, { text: prompt, attachments: [] });
          return NewThreadLinkMessage.PlacedThreadPrompt({ thread });
        });
    }),
  );
}

/**
 * A pull request's thread can be an older settled one no shell holds, so each environment with
 * the repository is asked, in order. A failed answer counts as none.
 */
class FindPullRequestThread extends Command.Service<FindPullRequestThread>()(
  "t3/PromptLinkFindPullRequestThread",
  {
    args: {
      targets: Schema.Array(Schema.Struct({ environmentId: EnvironmentId, projectId: ProjectId })),
      repository: Schema.String,
      number: Schema.Number,
    },
    success: NewThreadLinkMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ targets, repository, number }) =>
        Effect.gen(function* () {
          for (const { environmentId, projectId } of targets) {
            const answer = yield* api
              .pullRequestLinkedThreads({ environmentId, projectId, repository, number })
              .pipe(Effect.option);
            const thread = Option.getOrUndefined(answer)?.threads.find(
              (candidate) => candidate.archivedAt === null,
            );
            if (thread !== undefined) {
              return NewThreadLinkMessage.FoundPullRequestThread({
                thread: { environmentId, threadId: thread.id },
              });
            }
          }
          return NewThreadLinkMessage.MissedPullRequestThread();
        });
    }),
  );
}

/**
 * apps/web's PullRequestLinkCheckout: the pull request in a new worktree, a thread on it, and the
 * linked prompt in that thread's composer. Nothing is sent: checkout runs the project's setup
 * from the pull request's code, so only the user's press starts it.
 */
class CheckOutLinkedPullRequest extends Command.Service<CheckOutLinkedPullRequest>()(
  "t3/PromptLinkCheckOutPullRequest",
  {
    args: {
      project: ProjectItem,
      provider: ProviderInstanceId,
      model: Schema.String,
      url: Schema.String,
      prompt: Schema.String,
    },
    success: NewThreadLinkMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const inEnvironment = yield* makeInEnvironment;
      const sourceControl = yield* SourceControlApi.SourceControlApi;
      const drafts = yield* ComposerApi.ComposerApi;
      return ({ project, provider, model, url, prompt }) =>
        Effect.gen(function* () {
          const { environmentId } = project;
          const prepared = yield* sourceControl
            .preparePullRequestCheckout({
              environmentId,
              cwd: project.workspaceRoot,
              reference: url,
              mode: "worktree",
            })
            .pipe(Effect.mapError(SourceControlApi.describeSourceControlError));
          const threadId = yield* inEnvironment(
            environmentId,
            Effect.flatMap(Effect.service(ComposerApi.ComposerApi), (composer) =>
              composer.launchThread({
                projectId: project.id,
                provider,
                model,
                modelOptions: [],
                runtimeMode: "full-access",
                interactionMode: "default",
                workspace:
                  prepared.worktreePath === null
                    ? { type: "root", branch: prepared.branch }
                    : {
                        type: "existing_worktree",
                        worktreePath: prepared.worktreePath,
                        branch: prepared.branch,
                      },
                text: "",
                attachments: [],
                threadMentions: [],
              }),
            ),
          ).pipe(Effect.mapError(ComposerApi.composerErrorText));
          const thread = { environmentId, threadId };
          if (prompt.length > 0) {
            yield* drafts.saveDraft(threadKey(thread), { text: prompt, attachments: [] });
          }
          return NewThreadLinkMessage.CheckedOutPullRequest({ thread });
        }).pipe(
          Effect.catch((message) =>
            Effect.succeed(NewThreadLinkMessage.FailedCheckout({ message })),
          ),
        );
    }),
  );
}

/** apps/web's link clone: the repository's URL, into the machine's clone layout. */
export class CloneLinkedRepository extends Command.Service<CloneLinkedRepository>()(
  "t3/PromptLinkCloneRepository",
  {
    args: { environmentId: EnvironmentId, repository: Repository },
    success: NewThreadLinkMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const inEnvironment = yield* makeInEnvironment;
      return ({ environmentId, repository }) =>
        inEnvironment(
          environmentId,
          Effect.gen(function* () {
            const config = Option.getOrNull(
              yield* Effect.flatMap(ServerConfig, (service) => Stream.runHead(service.config)),
            );
            const root = config?.newProjectsRoot ?? null;
            if (config === null || root === null) return NewThreadLinkMessage.MissedCloneRoot();
            const remoteUrl = repository.url;
            const ghq = config.settings.ghqCloneLayout;
            const api = yield* SidebarApi.SidebarApi;
            return yield* api
              .cloneProject({
                title: getCloneDirectoryName(remoteUrl),
                remoteUrl,
                destinationPath: getCloneDestinationPath(
                  ghq ? getAddProjectInitialQuery(config.settings.addProjectBaseDirectory) : root,
                  getCloneDirectoryPath(remoteUrl, ghq),
                ),
              })
              .pipe(
                Effect.match({
                  onSuccess: (projectId) =>
                    NewThreadLinkMessage.StartedClone({ environmentId, projectId }),
                  onFailure: (error) =>
                    NewThreadLinkMessage.FailedClone({
                      message: SidebarApi.sidebarErrorText(error),
                    }),
                }),
              );
          }),
        );
    }),
  );
}

type Link = NewThreadLink;

/**
 * The link as read against the projects, as apps/web's: a project on a host whose name does not
 * say its forge, such as a self-hosted Forgejo, vouches for it. Until they load, any host reads.
 */
const parseLink = (props: NewThreadLinkProps, m?: Messages) =>
  parseNewThreadLink(props.search, m, {
    ...(m === undefined ? {} : { locale: localeOf(m) }),
    projects: props.projects,
    anyHost: !props.ready,
  });

const parsed = (props: NewThreadLinkProps): Link | null => {
  const result = parseLink(props);
  return result.ok ? result.value : null;
};

const repositoryOf = (link: Link): PromptLinkRepository | null =>
  link.kind === "new" ? link.repository : link.pullRequest.repository;

const repositoryName = (repository: PromptLinkRepository | null) =>
  repository === null ? "" : promptLinkRepositoryName(repository);

/** Projects most recently worked in first, so a link lands where the user last was. */
const recentProjects = (props: NewThreadLinkProps) => {
  const latest = new Map<string, string>();
  for (const thread of props.threads) {
    const key = `${thread.environmentId}:${thread.projectId}`;
    const seen = latest.get(key);
    if (seen === undefined || thread.updatedAt > seen) latest.set(key, thread.updatedAt);
  }
  const at = (project: ProjectItem) => latest.get(`${project.environmentId}:${project.id}`) ?? "";
  // apps/web's findPromptLinkProjects skips archived projects.
  return props.projects
    .filter((project) => project.archived !== true)
    .toSorted((a, b) => at(b).localeCompare(at(a)));
};

/** apps/web's readNewThreadProject: the checkout whose machine can start the thread. */
const newThreadProjectOf = (props: NewThreadLinkProps, project: ProjectItem): ProjectItem => {
  const to = props.providerFallbacks.find(
    ({ from }) => from.environmentId === project.environmentId && from.projectId === project.id,
  )?.to;
  return to === undefined
    ? project
    : (props.projects.find(
        (candidate) =>
          candidate.environmentId === to.environmentId && candidate.id === to.projectId,
      ) ?? project);
};

const lastActiveEnvironment = (props: NewThreadLinkProps): EnvironmentId | null => {
  let latest: ThreadItem | undefined;
  for (const thread of props.threads) {
    if (latest === undefined || thread.updatedAt > latest.updatedAt) latest = thread;
  }
  return latest?.environmentId ?? props.projects[0]?.environmentId ?? null;
};

/**
 * apps/web's clone target: the last active machine when it can clone; without thread history or a
 * local server, the only machine that can is the clear choice.
 */
const cloneEnvironment = (props: NewThreadLinkProps): EnvironmentId | null => {
  const last = lastActiveEnvironment(props);
  const able = props.cloneEnvironmentIds;
  if (last !== null && able.includes(last)) return last;
  return able.length === 1 ? (able[0] ?? null) : null;
};

const replaceRoute = (route: AppRoute) => Router.replace(AppRoute, route).pipe(Command.asNoop);

type LinkCommand =
  | ReturnType<typeof OpenLinkDraft.make>
  | ReturnType<typeof PlaceThreadPrompt.make>
  | ReturnType<typeof FindPullRequestThread.make>
  | ReturnType<typeof replaceRoute>;

interface Plan {
  readonly model: NewThreadLinkModel;
  readonly commands: ReadonlyArray<LinkCommand>;
}

const OPENING: NewThreadLinkModel = {
  stage: "opening",
  repository: null,
  thread: null,
  checkoutProject: null,
  checkoutError: null,
};
const opening = (...commands: ReadonlyArray<LinkCommand>): Plan => ({ model: OPENING, commands });
const showing = (model: Partial<NewThreadLinkModel>): Plan => ({
  model: { ...OPENING, ...model },
  commands: [],
});

const openDraft = (
  link: Link,
  environmentId: EnvironmentId,
  projectId: ProjectId | null,
  extraPrompt?: string,
) =>
  OpenLinkDraft.make({
    environmentId,
    projectId,
    prompt: [link.prompt?.text, extraPrompt].filter(Boolean).join("\n\n"),
    provider: link.kind === "new" ? link.provider : null,
    model: link.kind === "new" ? link.model : null,
  });

/** A draft without a project; the pull request's URL joins the prompt, since no checkout holds it. */
const scratchPlan = (props: NewThreadLinkProps, link: Link): Plan =>
  props.scratchEnvironmentId === null
    ? showing({ stage: "no-scratch" })
    : opening(
        openDraft(
          link,
          props.scratchEnvironmentId,
          null,
          link.kind === "pull-request" ? link.pullRequest.url : undefined,
        ),
      );

const threadPlan = (link: Link, thread: ScopedThreadRef): Plan =>
  link.prompt === null
    ? opening(replaceRoute(threadRoute(thread)))
    : opening(PlaceThreadPrompt.make({ thread, prompt: link.prompt.text, replace: false }));

/** apps/web's launch decision once no thread of the pull request was found. */
const projectPlan = (props: NewThreadLinkProps, link: Link): Plan => {
  const repository = repositoryOf(link);
  if (repository === null) return scratchPlan(props, link);
  const recent = findPromptLinkProjects(recentProjects(props), repository)[0];
  if (recent === undefined) return showing({ stage: "missing-repository", repository });
  const project = newThreadProjectOf(props, recent);
  if (link.kind === "new") return opening(openDraft(link, project.environmentId, project.id));
  // Checkout runs setup from the pull request's code, so a link alone must not start it.
  return showing({ stage: "pull-request-checkout", checkoutProject: project });
};

/** The first decision: a pull request's thread this client holds, or one to ask about. */
const firstPlan = (props: NewThreadLinkProps): Plan => {
  const link = parsed(props);
  if (link === null || !props.ready) return showing({});
  if (link.kind !== "pull-request") return projectPlan(props, link);
  const local = findPromptLinkPullRequestThread(props.threads, link.pullRequest);
  if (local !== undefined) {
    return threadPlan(link, { environmentId: local.environmentId, threadId: local.id });
  }
  const targets = findPromptLinkProjects(recentProjects(props), link.pullRequest.repository).map(
    (project) => ({ environmentId: project.environmentId, projectId: project.id }),
  );
  if (targets.length === 0) return projectPlan(props, link);
  const { repository, number } = link.pullRequest;
  return opening(FindPullRequestThread.make({ targets, repository: repository.path, number }));
};

const hiddenCharactersToast = (m: Messages, count: number) =>
  Toast.add({
    id: "prompt-link-hidden-characters",
    variant: "warning",
    title: m(msg("This prompt had hidden characters, it may be malicious")),
    description: m(
      msg`${plural(
        { count },
        {
          one: part`T3 Code removed ${{ count }} hidden character. Read the prompt before you send it.`,
          other: part`T3 Code removed ${{ count }} hidden characters. Read the prompt before you send it.`,
        },
      )}`,
    ),
    timeout: 0,
  });

const modelNoteText = (m: Messages, link: Link, note: ModelNote | null): ReadonlyArray<string> => {
  if (note === null || link.kind !== "new" || link.provider === null) return [];
  const provider = link.provider;
  return [
    note === "missing-provider"
      ? m(
          msg`The link asked for ${{ provider }}, which is not set up here, so your default model is used.`,
        )
      : m(
          msg`The link asked for ${{ model: link.model }}, which ${{ provider }} does not offer here, so its default model is used.`,
        ),
  ];
};

/**
 * apps/web's NewThreadLinkView: `/new?prompt=…` opens a draft in the repository's project with
 * the prompt in its composer and the requested model, a scratch draft without a repository, or
 * the pull request's thread. A missing repository offers a clone. App keys it on the search and
 * on `ready`, so each link decides once, after the shells arrive.
 */
const NewThreadLinkViewBase = Html.component({
  name: "NewThreadLinkView",
  props: NewThreadLinkProps,
  model: NewThreadLinkModel,
  message: NewThreadLinkMessage,
}).make({
  init: ($) => {
    const plan = firstPlan($.props);
    return $.set(plan.model).run(...plan.commands);
  },
  update: ($, message) => {
    const link = parsed($.props);
    if (link === null) return $.model;
    const m = messagesFor($.props.locale);
    const follow = (plan: Plan) => $.set(plan.model).run(...plan.commands);
    const hidden = link.prompt?.hiddenCharacters ?? 0;
    // apps/web's placeLinkedPrompt notices.
    const announce = (notes: ReadonlyArray<string>, warn = true) => {
      const added = $.send(
        Toast.Owner,
        Toast.add({
          id: "prompt-link-added",
          variant: "info",
          title: m(msg("Prompt added from a link")),
          description: [m(msg("Read it before you send.")), ...notes].join(" "),
        }),
      );
      return hidden === 0 || !warn
        ? added
        : added.send(Toast.Owner, hiddenCharactersToast(m, hidden));
    };
    return NewThreadLinkMessage.match(message, {
      OpenedDraft: ({ draftId, modelNote }) =>
        announce(modelNoteText(m, link, modelNote)).run(
          replaceRoute(AppRoute.Draft({ params: { draftId } })),
        ),
      FoundPullRequestThread: ({ thread }) => follow(threadPlan(link, thread)),
      MissedPullRequestThread: () => {
        const plan = projectPlan($.props, link);
        // apps/web's checkout page warns as it shows, before anything is checked out.
        return plan.model.stage === "pull-request-checkout" && hidden > 0
          ? follow(plan).send(Toast.Owner, hiddenCharactersToast(m, hidden))
          : follow(plan);
      },
      CheckedOutPullRequest: ({ thread }) =>
        (link.prompt === null ? $ : announce([], false)).run(replaceRoute(threadRoute(thread))),
      FoundThreadDraft: ({ thread }) => $.evolve({ stage: "replace-draft", thread }),
      PressedReplaceDraft: () =>
        link.prompt === null || $.model.thread === null
          ? $.model
          : $.evolve({ stage: "opening" }).run(
              PlaceThreadPrompt.make({
                thread: $.model.thread,
                prompt: link.prompt.text,
                replace: true,
              }),
            ),
      PressedKeepDraft: () =>
        $.model.thread === null ? $.model : $.run(replaceRoute(threadRoute($.model.thread))),
      PlacedThreadPrompt: ({ thread }) => announce([]).run(replaceRoute(threadRoute(thread))),
      PressedUseWithoutProject: () => follow(scratchPlan($.props, link)),
      PressedClone: () => {
        const repository = $.model.repository;
        const environmentId = cloneEnvironment($.props);
        if (repository === null) return $.model;
        if (environmentId === null) return $.evolve({ stage: "no-clone" });
        return $.evolve({ stage: "opening" }).run(
          CloneLinkedRepository.make({ environmentId, repository }),
        );
      },
      MissedCloneRoot: () => $.evolve({ stage: "no-clone" }),
      PressedCheckOut: () => {
        const project = $.model.checkoutProject;
        if (project === null || link.kind !== "pull-request") return $.model;
        const fallback = $.props.fallbackModels.find(
          (entry) => entry.environmentId === project.environmentId,
        );
        const provider = project.defaultProvider ?? fallback?.provider ?? null;
        const model = project.defaultModel ?? fallback?.model ?? null;
        if (provider === null || model === null) {
          return $.evolve({
            checkoutError: m(msg("Could not open a thread for the checkout")),
          });
        }
        return $.evolve({ checkoutError: null }).run(
          CheckOutLinkedPullRequest.make({
            project,
            provider,
            model,
            url: link.pullRequest.url,
            prompt: link.prompt?.text ?? "",
          }),
        );
      },
      FailedCheckout: ({ message: detail }) =>
        $.evolve({
          checkoutError: m(
            msg`${{ title: m(msg("Could not prepare the pull request checkout")) }}. ${{ detail }}`,
          ),
        }),
      FailedClone: ({ message: description }) =>
        $.evolve({ stage: "missing-repository" }).send(
          Toast.Owner,
          Toast.add({
            id: "prompt-link-clone",
            variant: "error",
            title: m(msg("Clone failed")),
            description,
          }),
        ),
      // The draft names the clone's project, which the shell lists once the clone lands.
      StartedClone: ({ environmentId, projectId }) =>
        link.kind === "pull-request"
          ? $.evolve({ stage: "clone-pending" })
          : $.evolve({ stage: "opening" }).run(openDraft(link, environmentId, projectId)),
    });
  },
  view: (h, model) => {
    const m = messagesFor(h.props.locale);
    const result = parseLink(h.props, m);
    const couldNotOpen = m(msg("Could not open the link"));
    if (!result.ok) return linkPage(h, { title: couldNotOpen, description: result.error });
    const repository = repositoryName(model.repository);
    switch (model.stage) {
      case "opening":
        return linkPage(h, { title: m(msg("Opening the link...")) });
      case "no-scratch":
        return linkPage(h, {
          title: couldNotOpen,
          description: m(
            msg("None of your machines can start a thread without a project right now."),
          ),
        });
      case "no-clone":
        return linkPage(h, {
          title: couldNotOpen,
          description: m(
            msg(
              "This machine cannot clone from a link. Update T3 Code on it, or clone the repository from the command palette.",
            ),
          ),
        });
      case "clone-pending":
        return linkPage(h, {
          title: m(msg`Cloning ${{ repository }}`),
          description: m(msg("Open this link again when the clone finishes.")),
        });
      case "replace-draft":
        return linkPage(h, {
          title: m(msg("Linked prompt ready")),
          description: m(
            msg("This thread already has a draft. Replace it with the linked prompt?"),
          ),
          actions: [
            Button(h, { size: "sm", onPress: NewThreadLinkMessage.PressedReplaceDraft() }).children(
              m(msg("Replace draft")),
            ),
            Button(h, {
              size: "sm",
              variant: "outline",
              onPress: NewThreadLinkMessage.PressedKeepDraft(),
            }).children(m(msg("Open thread"))),
          ],
        });
      case "pull-request-checkout": {
        if (result.value.kind !== "pull-request") return linkPage(h, { title: couldNotOpen });
        const { repository: pullRequestRepository, number } = result.value.pullRequest;
        const checkingOut = h.isRunning(CheckOutLinkedPullRequest);
        return linkPage(h, {
          title: m(
            msg`Check out ${{ pullRequest: `${promptLinkRepositoryName(pullRequestRepository)}#${number}` }}?`,
          ),
          description:
            model.checkoutError ??
            m(
              msg(
                "This puts the pull request's code in a new worktree and runs your project's setup script on it.",
              ),
            ),
          actions: [
            Button(h, {
              size: "sm",
              disabled: checkingOut,
              onPress: NewThreadLinkMessage.PressedCheckOut(),
            }).children(checkingOut ? m(msg("Checking out...")) : m(msg("Check out"))),
          ],
        });
      }
      case "missing-repository":
        return linkPage(h, {
          title: m(msg`You don't have ${{ repository }}`),
          description: m(msg("Clone it to work on it here, or start without a project.")),
          actions: [
            Button(h, {
              size: "sm",
              disabled: h.isRunning(CloneLinkedRepository),
              onPress: NewThreadLinkMessage.PressedClone(),
            }).children(m(msg`Clone ${{ repository }}`)),
            Button(h, {
              size: "sm",
              variant: "outline",
              onPress: NewThreadLinkMessage.PressedUseWithoutProject(),
            }).children(m(msg("Use without project"))),
          ],
        });
    }
  },
});

export const NewThreadLinkView = Component.provide(
  NewThreadLinkViewBase,
  Layer.mergeAll(
    OpenLinkDraft.layer,
    PlaceThreadPrompt.layer,
    FindPullRequestThread.layer,
    CloneLinkedRepository.layer,
    CheckOutLinkedPullRequest.layer,
  ),
);
