import {
  CommandId,
  type EnvironmentId,
  isLiveSubagentShell,
  MessageId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadFamily,
  type OrchestrationV2ThreadShell,
  resolveReportedProviderEnabled,
  type ScopedThreadRef,
  type ServerConfig,
  ThreadId,
} from "@t3tools/contracts";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { type AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import { type M, msg } from "gt-i18n";

import { scopeThreadRef } from "../environment/scoped.ts";
import { wasLaunchThreadIdTaken } from "../errors/orchestration.ts";
import { MarkedText, translatableMessage } from "../errors/translatable.ts";
import type { StartThreadTurnInput } from "../operations/commands.ts";
import { scheduledTaskDefaultModel } from "../scheduledTaskModel.ts";
import { DISK_CLEANUP_PROMPT } from "./diskCleanupPrompt.ts";
import type { EnvironmentShellState } from "./environmentShells.ts";
import type { EnvironmentProject } from "./models.ts";
import {
  type AtomCommand,
  type AtomCommandResult,
  atomCommandFailureMessage,
  awaitAtomResult,
  createRuntimeCommand,
  isAtomCommandInterrupted,
} from "./runtime.ts";

const THREAD_ID_PREFIX = "disk-cleanup-";

export class DiskCleanupError extends Schema.TaggedError<DiskCleanupError>()("DiskCleanupError", {
  message: Schema.String,
  i18nMessage: MarkedText,
}) {}

const NO_ANSWER = msg("This machine did not answer in time. Check its connection and try again.");
export const DISK_CLEANUP_LABEL = msg("Fix with an agent");
export const diskCleanupLabelFor = (name: string) => msg`Fix with an agent on ${{ name }}`;
export const DISK_CLEANUP_FAILED_TITLE = msg("Could not start the cleanup agent");
const noAnswer = () => new DiskCleanupError(translatableMessage(NO_ANSWER));

/** At work, waiting for an answer, or with background work left, even after its turn ended. */
const isBusy = (thread: OrchestrationV2ThreadShell) =>
  thread.archivedAt === null && thread.deletedAt === null && isLiveSubagentShell(thread);
const isRunningCleanup = (thread: OrchestrationV2ThreadShell) =>
  thread.id.startsWith(THREAD_ID_PREFIX) && isBusy(thread);

/** The agent's thread list leaves out side chats, so the prompt names the folders busy ones use. */
function cleanupPrompt(shell: OrchestrationV2ShellSnapshot | undefined): string {
  const folders = new Set(
    shell?.threads
      .filter((thread) => thread.lineage.sideChat === true && isBusy(thread))
      .map(
        (thread) =>
          thread.worktreePath ??
          shell.projects.find((project) => project.id === thread.projectId)?.workspaceRoot,
      ),
  );
  if (folders.size === 0) return DISK_CLEANUP_PROMPT;
  // oxlint-disable-next-line t3code/no-untranslated-copy -- prompt sent to the agent
  return `${DISK_CLEANUP_PROMPT}\n\nt3_thread_list leaves out side chats. Busy side chats work in these folders, so treat each one as used by a busy thread: ${JSON.stringify([...folders])}`;
}

/** Opens the machine's running cleanup chat, or starts one with its default model and mode. */
export function createDiskCleanupCommand<R, E, ScratchError, TurnError, FamilyError>(
  runtime: Atom.AtomRuntime<SecureRandom.SecureRandom | R, E>,
  deps: {
    /** The server's own rows: the app's thread list hides a thread before its archive is accepted. */
    readonly shellAtom: (id: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
    readonly threadFamilyAtom: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly threadId: ThreadId };
    }) => Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, FamilyError>>;
    readonly configValueAtom: (id: EnvironmentId) => Atom.Atom<ServerConfig | null>;
    readonly openScratch: AtomCommand<
      { readonly environmentId: EnvironmentId; readonly input: Record<string, never> },
      EnvironmentProject,
      ScratchError
    >;
    readonly startTurn: AtomCommand<
      { readonly environmentId: EnvironmentId; readonly input: StartThreadTurnInput },
      unknown,
      TurnError
    >;
  },
) {
  // Kept until the thread shows up in the list. The server can start the agent and still answer
  // with an error or not at all, but it takes each thread id once, so no retry starts a second one.
  const unconfirmed = new Map<EnvironmentId, ThreadId>();

  return createRuntimeCommand(runtime, {
    label: "environment-data:disk-cleanup:start",
    concurrency: {
      mode: "singleFlight",
      key: (input: {
        readonly environmentId: EnvironmentId;
        readonly creationSource: "web" | "mobile";
      }) => input.environmentId,
    },
    execute: Effect.fn("DiskCleanup.start")(function* (
      { environmentId, creationSource },
      registry,
    ) {
      const shellAtom = deps.shellAtom(environmentId);
      const waitForThreads = (
        done: (threads: ReadonlyArray<OrchestrationV2ThreadShell>) => boolean,
      ) =>
        AtomRegistry.toStream(registry, shellAtom).pipe(
          Stream.filter((shell) => shell.status === "live"),
          Stream.map((shell) => Option.getOrUndefined(shell.snapshot)?.threads ?? []),
          Stream.filter(done),
          Stream.runHead,
          Effect.map(Option.getOrElse((): ReadonlyArray<OrchestrationV2ThreadShell> => [])),
        );
      const random = yield* SecureRandom.SecureRandom;

      const threads = yield* waitForThreads(() => true).pipe(
        Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.fail(noAnswer()) }),
      );
      const running = threads.find(isRunningCleanup);
      if (running) return scopeThreadRef(environmentId, running.id);

      const start = Effect.fn("DiskCleanup.launch")(function* (threadId: ThreadId) {
        const project = yield* deps.openScratch.run(registry, { environmentId, input: {} });
        const config = registry.get(deps.configValueAtom(environmentId));
        // The machine's own defaults: the scratch project can override both, even to a looser mode.
        // The server still refuses a provider that is off for that project.
        const providers = config?.providers.filter((provider) =>
          resolveReportedProviderEnabled(config.settings, project.id, provider),
        );
        const modelSelection =
          config && providers
            ? resolveNewThreadModelSelection({
                defaultSelection: scheduledTaskDefaultModel({ ...config, providers }, null),
                fallbackSelection: config.settings.fallbackModelSelection,
                providers: config.providers,
                settings: config.settings,
                projectId: project.id,
                now: yield* Clock.currentTimeMillis,
              }).selection
            : null;
        if (!config || !modelSelection) {
          return yield* new DiskCleanupError(
            translatableMessage(msg("No model is available on this environment.")),
          );
        }
        const runtimeMode = config.settings.defaultRuntimeMode;
        unconfirmed.set(environmentId, threadId);
        yield* deps.startTurn.run(registry, {
          environmentId,
          input: {
            // New each time: the server answers a repeated id with its first refusal.
            commandId: CommandId.make(yield* random.uuidV4()),
            creationSource,
            threadId,
            message: {
              messageId: MessageId.make(yield* random.uuidV4()),
              role: "user",
              text: cleanupPrompt(Option.getOrUndefined(registry.get(shellAtom).snapshot)),
              attachments: [],
            },
            modelSelection,
            runtimeMode,
            interactionMode: "default",
            bootstrap: {
              createThread: {
                projectId: project.id,
                // oxlint-disable-next-line t3code/no-untranslated-copy -- stored thread title
                title: "Free up disk space",
                modelSelection,
                runtimeMode,
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                createdAt: DateTime.formatIso(yield* DateTime.now),
              },
            },
          },
        });
        return threadId;
      });
      const newId = random
        .uuidV4()
        .pipe(Effect.map((id) => ThreadId.make(`${THREAD_ID_PREFIX}${id}`)));

      const previous = unconfirmed.get(environmentId);
      const retry = previous !== undefined && !threads.some((thread) => thread.id === previous);
      const threadId = yield* start(retry ? previous : yield* newId).pipe(
        Effect.catchIf(
          (error) => retry && wasLaunchThreadIdTaken(error),
          Effect.fnUntraced(function* () {
            // The unsettled launch did start an agent. Open it, unless it is done or gone by now.
            const family = yield* awaitAtomResult(
              registry,
              deps.threadFamilyAtom({ environmentId, input: { threadId: previous! } }),
              { refresh: true },
            );
            const live = family.threads.find((thread) => thread.id === previous);
            return live && isRunningCleanup(live) ? live.id : yield* start(yield* newId);
          }),
        ),
        Effect.timeoutOrElse({ duration: "60 seconds", orElse: () => Effect.fail(noAnswer()) }),
      );

      yield* waitForThreads((list) => list.some((thread) => thread.id === threadId)).pipe(
        Effect.andThen(Effect.sync(() => unconfirmed.delete(environmentId))),
        Effect.timeoutOption("2 seconds"),
      );
      return scopeThreadRef(environmentId, threadId);
    }),
  });
}

/** Why the start failed, with the way out when the disk is too full to start anything. */
export function diskCleanupFailureMessage(
  result: Extract<AtomCommandResult<ScopedThreadRef, unknown>, { readonly _tag: "Failure" }>,
  resolve: M,
): string {
  // A connection that closed mid-request interrupts the run, which has no readable message.
  const reason = isAtomCommandInterrupted(result)
    ? resolve(NO_ANSWER)
    : atomCommandFailureMessage(result, resolve);
  const fullDisk = resolve(
    msg("If the disk is completely full, free some space on that machine by hand, then try again."),
  );
  return `${reason} ${fullDisk}`;
}
