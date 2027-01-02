import { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ScopedProjectRef } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ModelChoice, RuntimeModeValue } from "../../domain/composer/composerSchemas.ts";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";

import { listSessions, readSession, writeSession } from "../composer/composerDraftFile.ts";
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
  /** Null follows the workspace default, as apps/web's draft without `workspaceExplicit`. */
  envMode: Schema.NullOr(EnvMode),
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

/** The composer draft (text, attachments) of a draft session, under ComposerApi's draft store. */
export const draftComposerKey = (draftId: DraftId) => `draft:${draftId}`;

const DRAFT_NOT_SENT_TOAST_PREFIX = "chat-send-draft-not-sent:";
/** apps/web's "Message not sent" toast for a draft whose send stopped because the user left. */
export const draftNotSentToastId = (draftId: DraftId) => `${DRAFT_NOT_SENT_TOAST_PREFIX}${draftId}`;
export const parseDraftNotSentToastId = (id: string) =>
  id.startsWith(DRAFT_NOT_SENT_TOAST_PREFIX)
    ? DraftId.make(id.slice(DRAFT_NOT_SENT_TOAST_PREFIX.length))
    : null;

const decodeSession = Schema.decodeUnknownOption(DraftSession);
const ClearDraftSession = Command.make(
  "t3/newThread/ClearDraftSession",
  { args: { draftId: Schema.String } },
  ({ draftId }) =>
    Effect.sync(() => {
      writeSession(draftId, null);
      return Component.noop;
    }),
);

/**
 * A draft session, kept in apps/web's composer drafts as its draft thread, with the model and
 * modes in the draft beside it, as apps/web keeps them.
 */
export const draftSessionStore = (draftId: DraftId) => {
  const read = (): Option.Option<DraftSession> =>
    Option.flatMap(Option.fromNullishOr(readSession(draftId)), decodeSession);
  const write = (session: DraftSession) => void writeSession(draftId, session);
  return {
    read,
    get: Effect.sync(read),
    write,
    set: (session: DraftSession) => Effect.sync(() => write(session)),
    remove: Effect.sync(() => void writeSession(draftId, null)),
    clear: () => ClearDraftSession.make({ draftId }),
  };
};

/**
 * apps/web's checkout removal: every draft of the removed checkout, including one per thread
 * group, moves to a checkout the project keeps, on that machine as picked.
 */
export const moveProjectDraftSessions = (from: ScopedProjectRef, to: ScopedProjectRef) =>
  Effect.forEach(
    listSessions(),
    ([draftId]) => {
      const store = draftSessionStore(DraftId.make(draftId));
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
