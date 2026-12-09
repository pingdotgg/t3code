import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  isRuntimeModeAbove,
  type AgentSessionImportInput,
  type AgentSessionImportResult,
  type ProjectId,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import { ContextAgentDriver } from "@t3tools/provider-context-agent/server";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "../project/AgentSessionScanner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as AcpRegistrySessions from "../provider/AcpRegistrySessions.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ServerSettings from "../serverSettings.ts";

/** What binding one conversation to a thread came to. */
interface Bound {
  readonly threadId: ThreadId;
  /** A new thread was made for it, rather than one already holding it found. */
  readonly created: boolean;
  /** The thread still lacks the conversation's history. */
  readonly historyPending: boolean;
}

/**
 * Imports a project's context-agent conversations as threads bound to them, so memory and Goal
 * carry on. A conversation any thread already holds is not imported again. History fills in
 * after the import answers; a thread whose history did not come stays pending until the next.
 */
export class ContextAgentConversationImport extends Context.Service<
  ContextAgentConversationImport,
  {
    readonly importInto: (
      input: AgentSessionImportInput,
    ) => Effect.Effect<AgentSessionImportResult>;
  }
>()("ca-desktop/contextAgent/ContextAgentConversationImport") {}

const make = Effect.gen(function* () {
  const scanner = yield* AgentSessionScanner.AgentSessionScanner;
  const importer = yield* AgentSessionImporter.AgentSessionImporter;
  const projects = yield* ProjectService.ProjectService;
  const acpSessions = yield* AcpRegistrySessions.AcpRegistrySessions;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const random = yield* SecureRandom.SecureRandom;
  const ceiling = (yield* ServerSettings.ServerSettingsService).managedPolicy?.limits
    ?.maxRuntimeMode;
  const driver = ContextAgentDriver.driverKind;

  /** The conversation's own mode, kept under a managed policy's ceiling. */
  const runtimeModeOf = (mode: RuntimeMode): RuntimeMode =>
    ceiling !== undefined && isRuntimeModeAbove(mode, ceiling) ? ceiling : mode;

  const pendingOf = (threadId: ThreadId) =>
    threadManagement.getThreadShell(threadId).pipe(
      Effect.map(
        (thread) =>
          thread !== null &&
          AgentSessionImporter.isNativeHistoryPending({
            historyOrigin: thread.historyOrigin,
            hasRun: thread.latestRunId !== null,
          }),
      ),
    );

  const bind = Effect.fn("ContextAgentConversationImport.bind")(function* (
    projectId: ProjectId,
    thread: AgentSessionScanner.AgentSessionContextAgentThread,
  ) {
    const { instanceId, conversation } = thread;
    const sessionKey = { driver, instanceId, sessionId: conversation.sessionId };
    const owner = yield* acpSessions.findOwner(sessionKey);
    if (owner !== null) {
      return {
        threadId: owner,
        created: false,
        historyPending: yield* pendingOf(owner),
      } satisfies Bound;
    }
    // "default" follows the model the app has selected, so importing changes no model either.
    const provider = (yield* providerRegistry.getProviders).find(
      (candidate) => candidate.instanceId === instanceId,
    );
    const model = provider?.models.find((candidate) => candidate.isDefault)?.slug ?? "default";
    const launched = yield* Effect.result(
      startup.enqueueCommand(
        threadLaunch.launch({
          commandId: CommandId.make(yield* random.uuidV4()),
          projectId,
          title: conversation.title,
          modelSelection: { instanceId, model },
          runtimeMode: runtimeModeOf(conversation.runtimeMode),
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          workspaceStrategy:
            thread.worktree === null
              ? { type: "root" }
              : { type: "existing_worktree", worktreePath: thread.worktree.path },
          importedNativeThread: {
            ref: { driver, nativeId: conversation.sessionId, strength: "strong" },
            metadata: {
              itemIdentityVersion: 2,
              title: conversation.title,
              updatedAt: conversation.createdAt,
            },
          },
          createdBy: "user",
          creationSource: "web",
        }),
      ),
    );
    if (Result.isSuccess(launched)) {
      return {
        threadId: launched.success.threadId,
        created: true,
        historyPending: true,
      } satisfies Bound;
    }
    // Another import may have bound it meanwhile.
    const racedOwner = yield* acpSessions.findOwner(sessionKey);
    if (racedOwner !== null) {
      return {
        threadId: racedOwner,
        created: false,
        historyPending: yield* pendingOf(racedOwner),
      } satisfies Bound;
    }
    return yield* launched.failure;
  });

  const importInto = Effect.fn("ContextAgentConversationImport.importInto")(function* (
    input: AgentSessionImportInput,
  ) {
    const found = yield* projects.getById(input.projectId).pipe(
      Effect.tapCause((cause) => Effect.logWarning("Project not read for import", { cause })),
      Effect.orElseSucceed(() => Option.none()),
    );
    if (Option.isNone(found)) return { importedCount: 0, skippedCount: 0 };
    const { workspaceRoot } = found.value;
    let importedCount = 0;
    let skippedCount = 0;
    const historyPending: Array<ThreadId> = [];
    for (const thread of yield* scanner.contextAgentThreads(workspaceRoot)) {
      const bound = yield* Effect.result(bind(input.projectId, thread));
      if (Result.isFailure(bound)) {
        skippedCount += 1;
        yield* Effect.logWarning("Context-agent conversation not imported", {
          instanceId: thread.instanceId,
          cause: bound.failure,
        });
        continue;
      }
      if (bound.success.created) importedCount += 1;
      if (bound.success.historyPending) historyPending.push(bound.success.threadId);
    }
    // Each history is a `session/load` of the app; the import does not wait for them.
    yield* Effect.forEach(
      historyPending,
      (threadId) =>
        importer
          .importNativeHistory({ threadId, workspaceRoot })
          .pipe(Effect.ignoreCause({ log: true })),
      { concurrency: 2, discard: true },
    ).pipe(Effect.forkDetach, Effect.asVoid);
    return { importedCount, skippedCount };
  });

  return ContextAgentConversationImport.of({ importInto });
});

export const layer = Layer.effect(ContextAgentConversationImport, make);
