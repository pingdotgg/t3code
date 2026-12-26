import * as Route from "effect/ui/Route";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Schema from "effect/Schema";

import { IssuesRouteDef } from "./components/issue/issuesRoute.ts";
import { PullRequestsRouteDef } from "./components/pullRequest/pullRequestsRoute.ts";
import { LINK_HERE } from "./model.ts";

// A prompt link for a thread (`?prompt=`); App places it in the composer and drops these.
const threadLinkSearch = {
  prompt: Schema.optional(Schema.String),
  repo: Schema.optional(Schema.String),
  pr: Schema.optional(Schema.String),
  provider: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
};

export const SettingsSectionId = Schema.Literals([
  "appearance",
  "general",
  "providers",
  "projects",
  "archived",
  "scheduled-tasks",
  "keybindings",
  "diagnostics",
  "about",
  "chat",
  "diffs",
  "voice",
  "labs",
  "beta",
  "open-source-licenses",
  "connections",
  "access",
  "devices",
  "secrets",
  "tools",
  "source-control",
  "browser",
  "snap-shot",
  "integrations",
  "threads",
  "worktrees",
  "maintenance",
  "storage",
]);
export type SettingsSectionId = typeof SettingsSectionId.Type;

/** A new-thread draft session, as apps/web's composerDraftStore `DraftId`. */
export const DraftId = Schema.String.pipe(Schema.brand("DraftId"));
export type DraftId = typeof DraftId.Type;

/** A linked-thread route's environment: an id, or `LINK_HERE` for the message's own. */
const LinkEnvironment = Schema.Union([Schema.Literal(LINK_HERE), EnvironmentId]);

export const AppRoute = Route.union({
  Home: Route.make("/"),
  /** `host` (and `label`) with a `#token=` make apps/web's hosted "add backend" link. */
  Pair: Route.make("/pair", {
    search: { host: Schema.optional(Schema.String), label: Schema.optional(Schema.String) },
  }),
  /** `setup` names an agent to start setting up, as a chat banner's Set up asks. */
  Welcome: Route.make("/welcome", { search: { setup: Schema.optional(ProviderInstanceId) } }),
  ConnectAgent: Route.make("/connect-agent"),
  ConnectCli: Route.make("/connect"),
  /** An agent's OAuth authorization request (`AuthMcpAuthorizationRequest`) for an environment. */
  ApproveAgent: Route.make("/approve-agent", {
    search: {
      environment: Schema.optional(EnvironmentId),
      response_type: Schema.optional(Schema.String),
      client_id: Schema.optional(Schema.String),
      redirect_uri: Schema.optional(Schema.String),
      code_challenge: Schema.optional(Schema.String),
      code_challenge_method: Schema.optional(Schema.String),
      state: Schema.optional(Schema.String),
      resource: Schema.optional(Schema.String),
    },
  }),
  ProjectLanding: Route.make("/projects/:projectKey", {
    params: { projectKey: Schema.String },
  }),
  NewThread: Route.make("/new", {
    // The project picked in the palette or the sidebar, and its environment.
    search: {
      env: Schema.optional(EnvironmentId),
      project: Schema.optional(ProjectId),
      /** `chat.newWithoutProject`: the draft starts in the environment's scratch project. */
      noProject: Schema.optional(Schema.Literal("true")),
      /** "New thread on <branch>": the draft starts with this branch picked. */
      branch: Schema.optional(Schema.String),
      /** A group heading's "New thread in group": the group's id and name. */
      group: Schema.optional(Schema.String),
      groupName: Schema.optional(Schema.String),
      // A prompt link (`@t3tools/shared/promptLinks`); NewThreadLinkView reads these as raw text.
      prompt: Schema.optional(Schema.String),
      repo: Schema.optional(Schema.String),
      pr: Schema.optional(Schema.String),
      provider: Schema.optional(Schema.String),
      model: Schema.optional(Schema.String),
    },
  }),
  /** A new-thread draft session; its environment, project and pickers persist under the id. */
  Draft: Route.make("/draft/:draftId", {
    params: { draftId: DraftId },
  }),
  /** The primary environment's thread, by an older URL; App resolves the primary for it. */
  Thread: Route.make("/threads/:threadId", {
    params: { threadId: ThreadId },
  }),
  /** A copied thread link, apps/web's `/threads/$environmentId/$threadId`: forwards to the thread. */
  LegacyEnvironmentThread: Route.make("/threads/:environmentId/:threadId", {
    params: { environmentId: EnvironmentId, threadId: ThreadId },
    search: threadLinkSearch,
  }),
  PullRequests: PullRequestsRouteDef,
  Issues: IssuesRouteDef,
  Usage: Route.make("/usage"),
  /** apps/web's T3 Code Wrapped: the year over every machine, as a story. */
  Wrapped: Route.make("/wrapped"),
  Workflows: Route.make("/workflows", {
    search: {
      /** The environment whose workflows show; absent is the primary. */
      env: Schema.optional(EnvironmentId),
      run: Schema.optional(Schema.String),
      /** What is open beside the run: apps/web's JSON array of tabs, and which one shows. */
      pane: Schema.optional(Schema.String),
      tab: Schema.optional(Schema.String),
      definitions: Schema.optional(Schema.Literals(["true", "all"])),
      file: Schema.optional(Schema.String),
      /** Only what needs you, worked through as a queue, instead of every run. */
      view: Schema.optional(Schema.Literal("queue")),
      /** The picked question's run shows in place of the question. */
      detail: Schema.optional(Schema.Literal("run")),
    },
  }),
  Guest: Route.make("/guest"),
  Settings: Route.make("/settings"),
  SettingsSection: Route.make("/settings/:section", {
    params: { section: Schema.String },
    // apps/web's settings search: `project` and `machine` are the scope. On Environments,
    // `connect` (with `label`, `host`) opens Add environment for that machine.
    // `environmentId` and `instanceId` open one provider instance on that environment.
    search: {
      project: Schema.optional(Schema.String),
      connect: Schema.optional(Schema.String),
      label: Schema.optional(Schema.String),
      host: Schema.optional(Schema.String),
      environmentId: Schema.optional(EnvironmentId),
      instanceId: Schema.optional(ProviderInstanceId),
      // Last, as apps/web appends it to a link that named only `environmentId`.
      machine: Schema.optional(EnvironmentId),
    },
  }),
  /** A thread on an environment this client may not reach, read through one linked to it. */
  LinkedThread: Route.make("/linked/:viaEnvironmentId/:linkedEnvironmentId/:linkedThreadId", {
    params: {
      viaEnvironmentId: LinkEnvironment,
      linkedEnvironmentId: LinkEnvironment,
      linkedThreadId: ThreadId,
    },
  }),
  /** A thread in a given environment, as apps/web's `/$environmentId/$threadId`. */
  EnvironmentThread: Route.make("/:environmentId/:threadId", {
    params: { environmentId: EnvironmentId, threadId: ThreadId },
    search: threadLinkSearch,
  }),
  NotFound: Route.make("/*", { params: {} }),
});
export type AppRoute = typeof AppRoute.Type;

export const threadRoute = (ref: ScopedThreadRef): AppRoute =>
  AppRoute.EnvironmentThread({
    params: { environmentId: ref.environmentId, threadId: ref.threadId },
  });
