import { atomCommandFailureMessage, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { resolveDefaultWorktreeBaseBranch } from "@t3tools/client-runtime/state/vcs";
import {
  EnvironmentId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";

import { m } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { randomUUID, t3Platform } from "../../platform/native.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { projectSettingsOf, startNewChat } from "../../state/newChat.ts";
import { readThreadCanSteer } from "../../state/threadRun.ts";
import { waitForProject } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { vcsEnvironment } from "../../state/vcs.ts";
import {
  environmentProjects,
  environmentThreadDetails,
  environmentThreadShells,
  sendMessage,
} from "../../state/threads.ts";
import { buildIntentCatalog, type IntentCatalogSource } from "./intentCatalog.ts";

const CATALOG_PUBLISH_DELAY_MS = 1_000;

type ThreadRef = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

const catalogSourceAtom = Atom.make((get): IntentCatalogSource => {
  const labels = new Map<EnvironmentId, string>();
  const scheduledTasks: Array<IntentCatalogSource["scheduledTasks"][number]> = [];
  const presentations = get(environmentPresentations.presentationsAtom);
  for (const [environmentId, presentation] of presentations) {
    labels.set(environmentId, presentation.entry.target.label);
    if (presentation.connection.phase !== "connected") continue;
    const tasks = get(serverEnvironment.scheduledTasksLive({ environmentId, input: {} }));
    if (!AsyncResult.isSuccess(tasks)) continue;
    for (const task of tasks.value.tasks) {
      scheduledTasks.push({ environmentId, id: task.id, title: task.title });
    }
  }
  return {
    labels,
    // Rows keep a running thread's status while the opened app connects. Siri counts it only on a
    // connected machine.
    threads: get(environmentThreadShells.visibleThreadShellsAtom).map((thread) => {
      const connectionPhase = presentations.get(thread.environmentId)?.connection.phase;
      // Idle threads have no phase.
      return thread.connectionPhase === undefined || thread.connectionPhase === connectionPhase
        ? thread
        : { ...thread, connectionPhase };
    }),
    projects: get(environmentProjects.projectsAtom),
    scheduledTasks,
  };
}).pipe(Atom.withLabel("nitro:intent-catalog-source"));

const IntentRequest = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("openThread"),
    environmentId: EnvironmentId,
    threadId: ThreadId,
  }),
  Schema.Struct({
    action: Schema.Literal("sendMessage"),
    environmentId: EnvironmentId,
    threadId: ThreadId,
    text: Schema.String,
  }),
  Schema.Struct({
    action: Schema.Literal("newChat"),
    environmentId: EnvironmentId,
    projectId: ProjectId,
    text: Schema.String,
  }),
  Schema.Struct({
    action: Schema.Literal("runScheduledTask"),
    environmentId: EnvironmentId,
    taskId: ScheduledTaskId,
  }),
]);
type IntentRequest = typeof IntentRequest.Type;
const decodeEnvelope = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.String,
      expiresAt: Schema.optionalKey(Schema.Finite),
      request: IntentRequest,
    }),
  ),
);

interface Reply {
  readonly ok: boolean;
  readonly message?: string;
}

const VALUE_TIMEOUT_MS = 15_000;

/** Resolves once `atom` holds a value; a cold launch has none until its environment loads. */
function waitForValue<A>(
  atom: Atom.Atom<A | null>,
  timeoutMs = VALUE_TIMEOUT_MS,
): Promise<A | null> {
  const current = appAtomRegistry.get(atom);
  if (current !== null) return Promise.resolve(current);
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      unsubscribe();
      resolve(null);
    }, timeoutMs);
    const unsubscribe = appAtomRegistry.subscribe(atom, (value) => {
      if (value === null) return;
      clearTimeout(timeout);
      unsubscribe();
      resolve(value);
    });
  });
}

/** Waits while the environment connects. An action can open an app that is still reconnecting. */
const waitForConnection = (environmentId: EnvironmentId) =>
  waitForValue(
    Atom.map(environmentPresentations.connectionPhaseAtom(environmentId), (phase) =>
      phase === undefined || phase === "connecting" || phase === "reconnecting" ? null : phase,
    ),
    // Ends before the request expires, so the reply can name the real failure.
    10_000,
  );

const threadTitle = (ref: ThreadRef) =>
  appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref))?.title ?? "";

// Waiting on a thread or project can outlast the system's patience; a late mutation would run
// after Siri or Shortcuts reported failure, and a retry would run it twice.
const expiredReply = (): Reply => ({
  ok: false,
  message: m(msg("That took too long, so T3 Code didn't do it. Try again.")),
});

const threadMissingReply = (): Reply => ({
  ok: false,
  message: m(msg("That thread didn't load. Check that its environment is connected.")),
});

async function perform(request: IntentRequest, expiresAt: number | undefined): Promise<Reply> {
  const expired = () => expiresAt !== undefined && Date.now() >= expiresAt;
  switch (request.action) {
    case "openThread": {
      openAppLink({ kind: "thread", ...request });
      return { ok: true };
    }
    case "sendMessage": {
      const ref = { environmentId: request.environmentId, threadId: request.threadId };
      const loadBy = Date.now() + VALUE_TIMEOUT_MS;
      openAppLink({ kind: "thread", ...ref });
      await waitForConnection(request.environmentId);
      const threadAtom = environmentThreadDetails.threadAtom(ref);
      if ((await waitForValue(threadAtom, loadBy - Date.now())) === null) {
        return threadMissingReply();
      }
      if (expired()) return expiredReply();
      const outcome = await sendMessage({
        ...ref,
        text: request.text,
        canSteer: readThreadCanSteer(ref),
      });
      if (outcome === null) return threadMissingReply();
      if (outcome._tag === "Failure") {
        return { ok: false, message: atomCommandFailureMessage(outcome, m) };
      }
      return { ok: true, message: m(msg`Sent to ${{ title: threadTitle(ref) }}.`) };
    }
    case "newChat": {
      const [project, config] = await Promise.all([
        waitForProject(request),
        waitForValue(serverEnvironment.configValueAtom(request.environmentId)),
      ]);
      if (project === null || config === null) {
        return {
          ok: false,
          message: m(msg("That project didn't load. Check that its environment is connected.")),
        };
      }
      // The composer reads the project's refs first; without them a non-Git project could get
      // its default worktree mode.
      const refs = await waitForValue(
        Atom.map(
          vcsEnvironment.listRefs({
            environmentId: request.environmentId,
            input: { cwd: project.workspaceRoot, limit: 100 },
          }),
          (result) => (AsyncResult.isSuccess(result) ? result.value : null),
        ),
      );
      // Like the composer, don't guess the workspace mode without the branches.
      if (refs === null) {
        return {
          ok: false,
          message: m(msg("T3 Code couldn't read the project's branches. Try again.")),
        };
      }
      if (expired()) return expiredReply();
      const threadId = ThreadId.make(randomUUID());
      const started = await startNewChat({
        draft: {
          threadId,
          environmentId: request.environmentId,
          projectId: request.projectId,
          workspaceMode: null,
          baseBranch: refs.isRepo
            ? resolveDefaultWorktreeBaseBranch(
                refs.refs,
                projectSettingsOf(config, project).defaultWorktreeBaseBranch,
              )
            : null,
          startFromOrigin: null,
          repositories: null,
        },
        text: request.text,
        attachments: [],
        currentBranch: refs.refs.find((branch) => !branch.isRemote && branch.current)?.name ?? null,
        isGitRepo: refs.isRepo,
        // As in the composer before it lists the folders: the server plans the worktree.
        tracksGitRepositories: (project.trackedFolders?.length ?? 0) > 0,
      });
      if (started.failure !== null) return { ok: false, message: started.failure };
      if (!started.queued)
        openAppLink({ kind: "thread", environmentId: request.environmentId, threadId });
      return {
        ok: true,
        message: started.queued
          ? m(
              msg`Saved a chat in ${{ project: project.title }}. It starts when the environment connects.`,
            )
          : m(msg`Started a chat in ${{ project: project.title }}.`),
      };
    }
    case "runScheduledTask": {
      await waitForConnection(request.environmentId);
      if (expired()) return expiredReply();
      const outcome = await runAtomCommand(appAtomRegistry, serverEnvironment.runScheduledTaskNow, {
        environmentId: request.environmentId,
        input: { id: request.taskId },
      });
      if (outcome._tag === "Failure") {
        return { ok: false, message: atomCommandFailureMessage(outcome, m) };
      }
      return { ok: true, message: m(msg`Started ${{ title: outcome.value.task.title }}.`) };
    }
  }
}

/**
 * Answers App Intents (iOS) and Home Screen widget buttons (both platforms), and publishes the
 * iOS intent pickers' catalog.
 */
export function installAppIntents(): () => void {
  const platform = t3Platform();
  platform.setIntentListener((envelopeJson) => {
    const envelope = decodeEnvelope(envelopeJson);
    if (envelope._tag === "None") return;
    const { id, expiresAt, request } = envelope.value;
    void perform(request, expiresAt)
      .catch(() => ({ ok: false, message: m(msg("T3 Code couldn't do that.")) }))
      .then((reply) => platform.resolveIntent(id, JSON.stringify(reply)));
  });

  if (Platform.OS !== "ios") return () => platform.setIntentListener(undefined);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastJson: string | undefined;
  const publish = () => {
    timer = undefined;
    const { updatedAt: _ignored, ...catalog } = buildIntentCatalog(
      appAtomRegistry.get(catalogSourceAtom),
      new Date(),
    );
    // Only content changes count; the timestamp alone would republish on every tick.
    const json = JSON.stringify(catalog);
    if (json === lastJson) return;
    lastJson = json;
    platform.setIntentCatalog(JSON.stringify({ ...catalog, updatedAt: new Date().toISOString() }));
  };
  const unsubscribe = appAtomRegistry.subscribe(catalogSourceAtom, () => {
    timer ??= setTimeout(publish, CATALOG_PUBLISH_DELAY_MS);
  });
  timer = setTimeout(publish, CATALOG_PUBLISH_DELAY_MS);

  return () => {
    unsubscribe();
    if (timer !== undefined) clearTimeout(timer);
    platform.setIntentListener(undefined);
  };
}
