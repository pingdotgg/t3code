import { ThreadGroup } from "@t3tools/contracts";
import { EnvironmentId, ProjectId, type ScopedProjectRef, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ModelChoice, RuntimeModeValue } from "../../domain/composer/composerSchemas.ts";
import { storedJson, storedKeys } from "../../lib/storage.ts";
import { DraftId } from "../../routes.ts";

/** "previous" reuses the project's most recently updated worktree, as apps/web's picker offers. */
export const EnvMode = Schema.Literals(["local", "worktree", "previous"]);
export type EnvMode = typeof EnvMode.Type;
export const InteractionMode = Schema.Literals(["default", "plan"]);
/** apps/web's draft `environmentSelection`: load balancing picks the machine, or the user did. */
export const EnvironmentSelection = Schema.Literals(["auto", "manual"]);

/** What a draft session keeps across navigation and reload. */
/** apps/web's DraftCheckoutPullRequest: the pull request the draft's branch was checked out for. */
export const DraftCheckoutPullRequest = Schema.Struct({
  url: Schema.String,
  branch: Schema.String,
});
export type DraftCheckoutPullRequest = typeof DraftCheckoutPullRequest.Type;

export const DraftSession = Schema.Struct({
  environmentId: EnvironmentId,
  /** apps/web's group draft: the group the thread joins when sent. */
  group: Schema.optional(ThreadGroup),
  projectId: Schema.NullOr(ProjectId),
  /** Started without a project: the scratch project is looked up when the draft opens. */
  scratch: Schema.Boolean,
  pickedModel: Schema.NullOr(ModelChoice),
  extraModels: Schema.Array(ModelChoice),
  interactionMode: InteractionMode,
  /** Null follows the project's default permissions. */
  runtimeMode: Schema.NullOr(RuntimeModeValue),
  envMode: EnvMode,
  selectedBranch: Schema.NullOr(Schema.String),
  startFromOrigin: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** A branch checked out in another worktree moved the draft into that worktree. */
  worktreePath: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** This draft's choice of tracked repositories; null follows the project's last choice. */
  worktreeRepositories: Schema.NullOr(Schema.Array(Schema.String)).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** Null follows Settings → Connections' load balancing until a machine is picked. */
  environmentSelection: Schema.NullOr(EnvironmentSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** The machine load balancing picked; null while it hasn't. */
  loadBalancedEnvironmentId: Schema.NullOr(EnvironmentId).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /**
   * The thread id the draft starts as, minted with the session as apps/web's draft thread: its
   * terminal and right panel are kept under it, and carry over to the thread it becomes.
   */
  threadId: Schema.optional(ThreadId),
  /** Linked to the thread its first send makes, while the draft is still on that branch. */
  checkoutPullRequest: Schema.optionalKey(DraftCheckoutPullRequest),
});
export type DraftSession = typeof DraftSession.Type;

/** Storage key prefix of draft sessions; the sidebar lists and discards drafts by it. */
export const DRAFT_SESSION_STORAGE_PREFIX = "t3code.effect.draftSession.";
/** The composer draft (text, attachments) of a draft session, under ComposerApi's draft store. */
export const draftComposerKey = (draftId: DraftId) => `draft:${draftId}`;
export const draftSessionStore = (draftId: DraftId) =>
  storedJson(`${DRAFT_SESSION_STORAGE_PREFIX}${draftId}`, DraftSession);

/**
 * apps/web's checkout removal: every draft of the removed checkout, including one per thread
 * group, moves to a checkout the project keeps, on that machine as picked.
 */
export const moveProjectDraftSessions = (from: ScopedProjectRef, to: ScopedProjectRef) =>
  Effect.forEach(
    storedKeys().filter((key) => key.startsWith(DRAFT_SESSION_STORAGE_PREFIX)),
    (key) => {
      const store = storedJson(key, DraftSession);
      return Effect.flatMap(store.get, (session) =>
        Option.isSome(session) &&
        session.value.environmentId === from.environmentId &&
        session.value.projectId === from.projectId
          ? store.set({
              ...session.value,
              environmentId: to.environmentId,
              projectId: to.projectId,
              environmentSelection: "manual",
              loadBalancedEnvironmentId: null,
            })
          : Effect.void,
      );
    },
    { discard: true },
  );
