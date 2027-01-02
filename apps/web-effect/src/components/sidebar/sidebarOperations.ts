import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import * as ComposerApi from "../../services/ComposerApi.ts";
import * as SidebarApi from "../../services/SidebarApi.ts";
import * as T3Server from "../../services/T3Server.ts";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { getNewProjectRepository } from "@t3tools/client-runtime/operations/projects";

import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { encodeComposerContextFragment } from "@t3tools/shared/composerContextClipboard";

import { threadPath } from "../../model.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import { makeInEnvironment } from "../palette/paletteEnvironment.ts";
import { SidebarOperation } from "./sidebarSchema.ts";
import { draftIdOfComposerKey, removeDraftSession } from "./draftSessions.ts";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { clearPendingKeys } from "../composer/pendingKeys.ts";

const HOSTED_APP_URL = import.meta.env.VITE_HOSTED_APP_URL?.trim() || DEFAULT_HOSTED_APP_URL;

type Services = {
  readonly api: SidebarApi.SidebarApi["Service"];
  readonly server: T3Server.T3Server["Service"];
  readonly composer: ComposerApi.ComposerApi["Service"];
};

export type OperationError =
  | SidebarApi.SidebarError
  | SidebarApi.ClipboardWriteError
  | T3Server.T3ServerError;

/** What the sidebar and palette show when one of their operations fails. */
export const operationErrorText = (error: OperationError): string =>
  error._tag === "T3ServerRequestError"
    ? T3Server.t3ServerErrorText(error)
    : SidebarApi.sidebarErrorText(error);

type Target =
  | { readonly _tag: "Thread"; readonly ref: ScopedThreadRef }
  | { readonly _tag: "Project"; readonly ref: ScopedProjectRef }
  /** A project added to a machine the user picked. */
  | { readonly _tag: "Environment"; readonly environmentId: EnvironmentId }
  | { readonly _tag: "None" };

const targetOf = (operation: SidebarOperation): Target =>
  "thread" in operation
    ? { _tag: "Thread", ref: operation.thread }
    : "project" in operation
      ? { _tag: "Project", ref: operation.project }
      : "environmentId" in operation && operation.environmentId !== undefined
        ? { _tag: "Environment", environmentId: operation.environmentId }
        : { _tag: "None" };

const environmentOf = (target: Target): EnvironmentId | null =>
  target._tag === "Environment"
    ? target.environmentId
    : target._tag === "None"
      ? null
      : target.ref.environmentId;

const servicesNow = Effect.gen(function* () {
  return {
    api: yield* SidebarApi.SidebarApi,
    server: yield* T3Server.T3Server,
    composer: yield* ComposerApi.ComposerApi,
  } satisfies Services;
});

/**
 * Runs the sidebar's and palette's server operations through SidebarApi and T3Server, against
 * the environment of the thread or project they name.
 */
/** Adds a project as the AddProject operation does, and says where it landed. */
export const makeProjectAdder = Effect.gen(function* () {
  const root = yield* servicesNow;
  const environments = yield* EnvironmentServices.EnvironmentServices;
  return (operation: Extract<SidebarOperation, { readonly _tag: "AddProject" }>) =>
    Effect.flatMap(environments.primaryId, (primaryId) => {
      const environmentId = operation.environmentId ?? primaryId;
      const add = (services: Services) => services.api.addProject(operation);
      return (
        environmentId === primaryId
          ? add(root)
          : Effect.provide(Effect.flatMap(servicesNow, add), environments.get(environmentId))
      ).pipe(Effect.map((projectId) => ({ environmentId, projectId })));
    });
});

/** Where a new project's repository goes: a host, and the account or group that holds it. */
export interface NewProjectPublish {
  readonly provider: SourceControlProviderKind;
  readonly owner: string | null;
}

export type NewProjectPublishOutcome =
  | { readonly _tag: "Published"; readonly nameWithOwner: string }
  | { readonly _tag: "PublishFailed"; readonly message: string };

/** apps/web's useNewProject: makes the project on its machine, and says where it landed. */
export const makeNewProjectCreator = Effect.gen(function* () {
  const inEnvironment = yield* makeInEnvironment;
  const environments = yield* EnvironmentServices.EnvironmentServices;
  return (input: { readonly environmentId: EnvironmentId | null; readonly name: string }) =>
    Effect.flatMap(
      input.environmentId === null ? environments.primaryId : Effect.succeed(input.environmentId),
      (environmentId) =>
        inEnvironment(
          environmentId,
          Effect.gen(function* () {
            const server = yield* T3Server.T3Server;
            const created = yield* server.createNewProject(input.name);
            return { ...created, environmentId };
          }),
        ),
    );
});

/**
 * apps/web's publishNewRepository: a private repository for a new project on the host. A failed
 * publish leaves the project; it says why.
 */
export const makeNewProjectPublisher = Effect.gen(function* () {
  const inEnvironment = yield* makeInEnvironment;
  return (input: {
    readonly environmentId: EnvironmentId;
    readonly workspaceRoot: string;
    readonly publish: NewProjectPublish;
  }): Effect.Effect<NewProjectPublishOutcome, OperationError> =>
    inEnvironment(
      input.environmentId,
      Effect.gen(function* () {
        const server = yield* T3Server.T3Server;
        return yield* server.publishRepository({
          cwd: input.workspaceRoot,
          provider: input.publish.provider,
          repository: getNewProjectRepository(input.publish, input.workspaceRoot),
          visibility: "private",
        });
      }).pipe(
        Effect.map((result): NewProjectPublishOutcome => ({
          _tag: "Published",
          nameWithOwner: result.repository.nameWithOwner,
        })),
        Effect.catch((error) =>
          Effect.succeed<NewProjectPublishOutcome>({
            _tag: "PublishFailed",
            message:
              error._tag === "T3ServerRequestError" &&
              error.cause instanceof Error &&
              error.cause.message.trim().length > 0
                ? error.cause.message
                : error.message,
          }),
        ),
      ),
    );
});

export const makeOperationRunner = Effect.gen(function* () {
  const root = yield* servicesNow;
  const environments = yield* EnvironmentServices.EnvironmentServices;
  const registry = yield* AtomRegistry.AtomRegistry;
  const runOne = (
    operation: SidebarOperation,
    target: Target,
  ): Effect.Effect<void, OperationError> => {
    if (operation._tag === "CopyThreadLink" && target._tag === "Thread") {
      return Effect.suspend(() =>
        root.api.copyText(
          `${typeof location === "undefined" ? "" : location.origin}${threadPath(target.ref)}`,
        ),
      );
    }
    const environmentId = environmentOf(target);
    if (operation._tag === "DiscardDraft") {
      // apps/web: a discarded draft's pasted keys go with it.
      clearPendingKeys(registry, operation.key);
    }
    // Drafts are keyed by the sidebar's own row keys, so they stay on the root.
    return environmentId === null || operation._tag === "DiscardDraft"
      ? runOperation(root, operation, target)
      : Effect.flatMap(environments.primaryId, (primaryId) =>
          environmentId === primaryId
            ? runOperation(root, operation, target)
            : Effect.provide(
                Effect.flatMap(servicesNow, (services) =>
                  runOperation(services, operation, target),
                ),
                environments.get(environmentId),
              ),
        );
  };
  return (operation: SidebarOperation): Effect.Effect<void, OperationError> =>
    operation._tag === "PinProject"
      ? Effect.forEach(operation.members, (ref) => runOne(operation, { _tag: "Project", ref }), {
          concurrency: "unbounded",
          discard: true,
        })
      : operation._tag === "JoinNewThreadGroup"
        ? // One id for every machine: a group is joined across environments by id.
          Effect.flatMap(Effect.sync(crypto.randomUUID.bind(crypto)), (id) =>
            Effect.forEach(
              operation.threads,
              ({ thread, expectedGroup }) =>
                runOne(
                  SidebarOperation.SetThreadGroup({
                    thread,
                    group: { id, name: operation.name },
                    expectedGroup,
                  }),
                  { _tag: "Thread", ref: thread },
                ),
              { concurrency: "unbounded", discard: true },
            ),
          )
        : runOne(operation, targetOf(operation));
});

const onThread = <E>(
  target: Target,
  run: (threadId: ThreadId) => Effect.Effect<void, E>,
): Effect.Effect<void, E> => (target._tag === "Thread" ? run(target.ref.threadId) : Effect.void);

const onProject = <E>(
  target: Target,
  run: (projectId: ProjectId) => Effect.Effect<void, E>,
): Effect.Effect<void, E> => (target._tag === "Project" ? run(target.ref.projectId) : Effect.void);

function runOperation(
  { api, server, composer }: Services,
  operation: SidebarOperation,
  target: Target,
): Effect.Effect<void, OperationError> {
  switch (operation._tag) {
    case "RenameThread":
      return onThread(target, (threadId) =>
        server.renameThread({ threadId, title: operation.title }),
      );
    case "SnoozeUntil":
      return onThread(target, (threadId) =>
        Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
          server.snoozeThread({
            threadId,
            durationHours: Math.max(
              1 / 60,
              (Date.parse(operation.snoozedUntil) - nowMs) / 3_600_000,
            ),
          }),
        ),
      );
    case "PinAt":
      return onThread(target, (threadId): Effect.Effect<void, OperationError> =>
        operation.orderKey
          ? api.pinThreadAt({ threadId, orderKey: operation.orderKey })
          : server.setPinnedThread({ threadId, pinned: true }),
      );
    case "ReorderPinned":
      return onThread(target, (threadId) =>
        api.reorderPinnedThread({ threadId, orderKey: operation.orderKey }),
      );
    case "ReorderActive":
      return onThread(target, (threadId) =>
        api.reorderActiveThread({ threadId, orderKey: operation.orderKey }),
      );
    case "RestoreUnsettled":
      return onThread(target, (threadId) =>
        api.restoreUnsettledThread({ threadId, restoreUnsettledAt: operation.restoreUnsettledAt }),
      );
    case "SetAutoSettle":
      return onThread(target, (threadId) =>
        api.setThreadAutoSettle({ threadId, enabled: operation.enabled }),
      );
    // Split per thread where the operation is dispatched, so each runs on its own machine.
    case "JoinNewThreadGroup":
      return Effect.void;
    case "SetThreadGroup":
      return onThread(target, (threadId) =>
        api.setThreadGroup({
          threadId,
          group: operation.group,
          expectedGroup: operation.expectedGroup,
        }),
      );
    case "RegenerateTitle":
      return onThread(target, (threadId) => api.regenerateThreadTitle(threadId));
    case "VisitThread":
      return onThread(target, (threadId) =>
        api.visitThread({ threadId, visitedAt: operation.visitedAt }),
      );
    case "CopyText":
      return api.copyText(operation.text);
    case "CopyThreadLink":
      return Effect.void;
    case "CopyThreadChip": {
      const target = threadChipCopyTarget(operation.thread, operation.title, HOSTED_APP_URL);
      return api.copyWithContext(
        target.value,
        target.fragment ? encodeComposerContextFragment(target.fragment) : null,
      );
    }
    case "AddProject":
      return api.addProject(operation).pipe(Effect.asVoid);
    case "CreateNewProject":
      return server.createNewProject(operation.name).pipe(Effect.asVoid);
    case "CloneProject":
      return api
        .cloneProject({
          title: operation.title,
          destinationPath: operation.destinationPath,
          remoteUrl: operation.remoteUrl,
          provider: operation.provider,
          repository: operation.repository,
        })
        .pipe(Effect.asVoid);
    case "TurnIntoProject":
      return onThread(target, (threadId) =>
        api.turnThreadIntoProject(threadId).pipe(Effect.asVoid),
      );
    case "CloseGuestShare":
      return onThread(target, (threadId) => api.closeGuestShare(threadId, operation.shareId));
    case "DiscardDraft": {
      const cleared = composer.saveDraft(operation.key, { text: "", attachments: [] });
      const draftId = draftIdOfComposerKey(operation.key);
      return draftId === null ? cleared : Effect.andThen(cleared, removeDraftSession(draftId));
    }
    case "PinProject":
      return onProject(target, (projectId) =>
        api.updateProject({ projectId, pinned: operation.pinned }),
      );
  }
}
