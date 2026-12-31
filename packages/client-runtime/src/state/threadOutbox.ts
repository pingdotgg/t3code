import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import { CommandId, EnvironmentId, type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { threadIssueKeysEqual } from "@t3tools/contracts/issue";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { setBackgroundUse } from "../connection/backgroundUse.ts";
import { isTransportConnectionErrorMessage } from "../errors/transport.ts";
import { DraftLinkedIssue, draftLinkedIssueLinkInput } from "../issueAgentTasks.ts";
import type { LinkThreadIssueInput } from "../operations/commands.ts";
import { presentThreadShell, type EnvironmentThreadShell } from "./models.ts";
import type { EnvironmentShellStatus } from "./shell.ts";
import { runAtomCommand, type AtomCommand } from "./runtime.ts";
import type { ThreadFamilyRead } from "./threadFamilies.ts";

const THREAD_OUTBOX_MAX_RETRY_DELAY_MS = 16_000;
/** The user cannot see or cancel a waiting link, so it may not keep a closed app connected for good. */
const ISSUE_LINK_BACKGROUND_USE_MS = 300_000;

export function threadOutboxRetryDelayMs(attempt: number): number {
  return Math.min(1_000 * 2 ** Math.max(0, attempt - 1), THREAD_OUTBOX_MAX_RETRY_DELAY_MS);
}

export type ThreadOutboxDeliveryAction = "wait" | "remove" | "send";

export function resolveThreadOutboxDeliveryAction(input: {
  readonly isCreation: boolean;
  readonly threadExists: boolean;
  readonly shellStatus: EnvironmentShellStatus;
  readonly environmentConnected: boolean;
  /**
   * Set when the shell can leave idle subagent children out: absence alone is not deletion there,
   * only a settled family read without the row is.
   */
  readonly familyRead?: ThreadFamilyRead;
}): ThreadOutboxDeliveryAction {
  if (input.isCreation) {
    if (input.threadExists) {
      return "remove";
    }
    // Wait for live shells; an unsynchronized list can hide delivered creations and cause duplicate re-issuance.
    return input.environmentConnected && input.shellStatus === "live" ? "send" : "wait";
  }
  if (!input.threadExists) {
    return input.shellStatus === "live" &&
      (input.familyRead === undefined || input.familyRead === "settled")
      ? "remove"
      : "wait";
  }
  return input.environmentConnected ? "send" : "wait";
}

function errorMessage(error: unknown): string | null {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "object" && error !== null && "message" in error) {
    return typeof error.message === "string" ? error.message : null;
  }
  return typeof error === "string" ? error : null;
}

/** Dispatch/auth rejections invalidate payloads; other typed failures may be disconnected transports and must retry. */
export function shouldRetryThreadOutboxDelivery(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "_tag" in error) {
    switch (error._tag) {
      case "OrchestrationDispatchCommandError":
      case "EnvironmentAuthorizationError":
        return false;
      case "ConnectionTransientError":
      case "RpcClientError":
      case "EnvironmentRpcUnavailableError":
      case "EnvironmentNotRegisteredError":
        return true;
      // A shared upload's failure decides by what made the upload fail.
      case "AttachmentUploadError":
        return "cause" in error && shouldRetryThreadOutboxDelivery(error.cause);
      default:
        break;
    }
  }
  return isTransportConnectionErrorMessage(errorMessage(error));
}

export const PendingIssueLink = Schema.Struct({
  environmentId: EnvironmentId,
  pairingId: Schema.optional(Schema.String),
  threadId: ThreadId,
  commandId: CommandId,
  linkedIssue: DraftLinkedIssue,
});
export type PendingIssueLink = typeof PendingIssueLink.Type;

const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);

/** Retry only the link after a successful launch. A stalled tracker must not hold up follow-ups. */
export function installIssueLinkDelivery(options: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly linksAtom: Atom.Atom<ReadonlyArray<PendingIssueLink>>;
  readonly threadsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly readyAtom: (id: EnvironmentId) => Atom.Atom<boolean>;
  readonly hasAccess: (id: EnvironmentId) => boolean;
  readonly linkIssue: AtomCommand<
    { environmentId: EnvironmentId; input: LinkThreadIssueInput },
    unknown,
    unknown
  >;
  readonly remove: (id: CommandId) => Promise<void>;
  readonly onLinked?: (link: PendingIssueLink) => void;
}) {
  const { registry, linksAtom, readyAtom } = options;
  const delivering = new Map<CommandId, Fiber.Fiber<void>>();

  const attempt = Effect.fn("ThreadOutbox.deliverIssueLink")(function* (link: PendingIssueLink) {
    const { environmentId, threadId, linkedIssue, commandId } = link;
    const thread = registry
      .get(options.threadsAtom)
      .find((candidate) => candidate.environmentId === environmentId && candidate.id === threadId);
    if (!thread?.issues?.some((issue) => threadIssueKeysEqual(issue, linkedIssue))) {
      const result = yield* Effect.promise(() =>
        runAtomCommand(
          registry,
          options.linkIssue,
          {
            environmentId,
            input: { ...draftLinkedIssueLinkInput(linkedIssue, threadId), commandId },
          },
          { reportFailure: false },
        ),
      );
      if (result._tag === "Success") {
        options.onLinked?.(link);
      } else {
        if (!options.hasAccess(environmentId)) return;
        const error = Cause.squash(result.cause);
        if (
          Cause.hasInterrupts(result.cause) ||
          isAuthorizationError(error) ||
          shouldRetryThreadOutboxDelivery(error)
        )
          return;
        yield* Effect.logWarning("[thread-outbox] could not link issue to created thread", {
          environmentId,
          threadId,
          error,
        });
      }
    }
    yield* Effect.promise(() => options.remove(commandId));
  });

  const readyLinks = Atom.make((get) =>
    get(linksAtom).filter((link) => get(readyAtom(link.environmentId))),
  );
  const deliver = Effect.fn("ThreadOutbox.retryIssueLink")(function* (link: PendingIssueLink) {
    let tries = 0;
    while (registry.get(readyLinks).includes(link)) {
      yield* attempt(link).pipe(
        Effect.catchDefect((error) =>
          Effect.logWarning("[thread-outbox] issue link delivery failed", {
            commandId: link.commandId,
            error,
          }),
        ),
        Effect.uninterruptible,
      );
      if (!registry.get(linksAtom).includes(link)) return;
      yield* Effect.sleep(threadOutboxRetryDelayMs(++tries));
    }
  });

  function sync(links: ReadonlyArray<PendingIssueLink>) {
    for (const [id, fiber] of delivering) {
      if (!links.some((link) => link.commandId === id)) {
        delivering.delete(id);
        Effect.runFork(Fiber.interrupt(fiber));
      }
    }
    for (const link of links) {
      if (!delivering.has(link.commandId)) {
        delivering.set(
          link.commandId,
          Effect.runFork(Effect.yieldNow.pipe(Effect.andThen(deliver(link)))),
        );
      }
    }
  }
  const unsubscribe = registry.subscribe(readyLinks, sync, { immediate: true });
  const backgroundTime = Atom.family((_id: CommandId) =>
    Atom.make(Effect.sleep(ISSUE_LINK_BACKGROUND_USE_MS)),
  );
  const stopNamingLinks = registry.subscribe(
    Atom.make((get) =>
      get(linksAtom).filter((link) => get(backgroundTime(link.commandId)).waiting),
    ),
    (links) =>
      setBackgroundUse(
        "issue-links",
        links.map(({ environmentId }) => environmentId),
      ),
    { immediate: true },
  );
  return () => {
    unsubscribe();
    stopNamingLinks();
    setBackgroundUse("issue-links", []);
    sync([]);
  };
}

/** A queued thread creation, as much of it as the list needs to show it before the server has it. */
export interface PendingThreadCreationInput {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly createdAt: string;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
  readonly creation: {
    readonly projectId: ProjectId;
    readonly branch: string | null;
    readonly workspaceMode: "local" | "worktree";
    readonly worktreePath: string | null;
  };
}

/** The thread shell a queued creation lists as until the server reports its own. */
export function pendingThreadCreationShell(
  input: PendingThreadCreationInput,
  title: string,
): EnvironmentThreadShell {
  const { creation } = input;
  const timestamp = DateTime.makeUnsafe(input.createdAt);
  return presentThreadShell(input.environmentId, {
    id: input.threadId,
    projectId: creation.projectId,
    title,
    providerInstanceId: input.modelSelection.instanceId,
    modelSelection: input.modelSelection,
    runtimeMode: input.runtimeMode ?? DEFAULT_RUNTIME_MODE,
    interactionMode: input.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE,
    branch: creation.branch,
    pullRequests: [],
    worktreePath: creation.workspaceMode === "worktree" ? null : creation.worktreePath,
    linkedPullRequest: null,
    branchPullRequest: null,
    lineage: { rootThreadId: input.threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "mobile",
    activeProviderThreadId: null,
    latestRunId: null,
    activeRunId: null,
    status: "preparing",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: timestamp,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    deletedAt: null,
  });
}
