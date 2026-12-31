import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Router from "effect/ui/Router";
import * as UiAtom from "effect/ui/UiAtom";
import { Toaster } from "../../ui/Toaster.ts";
import { errorDisplayMessage, gitCommandErrorDetail } from "@t3tools/client-runtime/errors";
import { msg } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { LiveShells } from "../../queries/LiveShells.ts";
import { clientRpcRequiredScopes } from "@t3tools/contracts/clientRpcPermissions";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import { WS_METHODS } from "@t3tools/contracts/rpc";

import { currentLocale, messagesFor } from "../../i18n/messages.ts";
import { failureReason } from "../../lib/failureReason.ts";
import { storedAtom, storedAtomSnapshot } from "../../lib/storage.ts";
import { formatWorktreePathForDisplay } from "../../lib/worktreeCleanup.ts";
import { Confirmations } from "../../ui/Confirmations.ts";
import { ThemeMode } from "../../lib/theme.ts";
import * as ComposerApi from "../../services/ComposerApi.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import * as Environments from "../../services/Environments.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import * as SidebarApi from "../../services/SidebarApi.ts";
import * as T3Server from "../../services/T3Server.ts";
import { AppRoute, DraftId } from "../../routes.ts";
import { makeReopenInterruptedSnapShotSetup } from "../desktop/snapshot/snapShotSetupResume.ts";
import { forgetThreadDetailsExpanded } from "../thread/threadDetailsExpanded.ts";
import { AppMessage } from "./appSchema.ts";
import { emptyStore, type PanelStores } from "./appState.ts";
import { draftComposerKey, draftSessionStore } from "../newThread/draftSession.ts";
import { savePullRequestGuidePanel } from "../panel/panelFront.ts";
import { rightPanelNow } from "../panel/rightPanelStore.ts";
import { AskDraft, handoffDraftText } from "../pullRequest/pullRequestHandoff.ts";

export class CheckAuth extends Command.Service<CheckAuth>()("t3/CheckAuth", {
  args: {},
  success: AppMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const server = yield* T3Server.T3Server;
      const router = yield* Router.Router;
      const reopenSnapShotSetup = yield* makeReopenInterruptedSnapShotSetup;
      // The pairing token leaves the URL: replacing the route drops undeclared search params.
      const dropPairingToken = Router.currentRoute(AppRoute).pipe(
        Effect.flatMap((route) => router.replace(route._tag === "Pair" ? AppRoute.Home() : route)),
        Effect.provideService(Router.Router, router),
      );
      return () =>
        server.checkAuth.pipe(
          Effect.tap((result) =>
            result._tag === "Authenticated" && result.pairedFromUrl
              ? dropPairingToken
              : Effect.void,
          ),
          Effect.tap((result) =>
            result._tag === "Authenticated" ? reopenSnapShotSetup : Effect.void,
          ),
          Effect.map((result) =>
            result._tag === "Authenticated"
              ? AppMessage.CheckedAuth({ authenticated: true, reason: "" })
              : AppMessage.CheckedAuth({
                  authenticated: false,
                  reason: result.reason,
                  ...(result.pairingError === undefined
                    ? {}
                    : { pairingError: result.pairingError }),
                }),
          ),
        );
    }),
  );
}

/**
 * apps/web's startAsk: a draft session whose composer holds the question and its context chips,
 * and, for an ask from the Guide, whose right panel opens on the pull request's Guide. Nothing is
 * sent.
 */
export class OpenAskDraft extends Command.Service<OpenAskDraft>()("t3/OpenAskDraft", {
  args: { project: ScopedProjectRef, prompt: Schema.String, draft: AskDraft },
  success: AppMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const composer = yield* ComposerApi.ComposerApi;
      const registry = yield* AtomRegistry.AtomRegistry;
      return ({ project, prompt, draft }) =>
        Effect.gen(function* () {
          const draftId = DraftId.make(SecureRandom.uuidV4Unsafe());
          const threadId = ThreadId.make(SecureRandom.uuidV4Unsafe());
          yield* draftSessionStore(draftId).set({
            environmentId: project.environmentId,
            projectId: project.projectId,
            scratch: false,
            pickedModel: null,
            extraModels: [],
            interactionMode: "default",
            runtimeMode: null,
            envMode: null,
            selectedBranch: null,
            startFromOrigin: false,
            worktreePath: null,
            worktreeRepositories: null,
            environmentSelection: null,
            loadBalancedEnvironmentId: null,
            threadId,
          });
          yield* composer.saveDraft(draftComposerKey(draftId), {
            text: handoffDraftText({ prompt, reviewComments: draft.reviewComments }),
            attachments: [],
          });
          if (draft.pullRequest !== undefined) {
            yield* savePullRequestGuidePanel(
              { environmentId: project.environmentId, threadId },
              draft.pullRequest,
              project.projectId,
            ).pipe(Effect.provideService(AtomRegistry.AtomRegistry, registry));
          }
          return AppMessage.OpenedAskDraft({
            draftId,
            thread: { environmentId: project.environmentId, threadId },
            reviewComments: draft.reviewComments,
            keepGuide: draft.pullRequest !== undefined,
          });
        });
    }),
  );
}

export class CreateThread extends Command.Service<CreateThread>()("t3/CreateThread", {
  args: {
    environmentId: EnvironmentId,
    projectId: ProjectId,
    title: Schema.String,
    provider: ProviderInstanceId,
    model: Schema.String,
    interactionMode: Schema.optional(Schema.Literals(["default", "plan"])),
    runtimeMode: Schema.optional(Schema.Literals(["full-access", "auto", "approval-required"])),
    initialPrompt: Schema.optional(Schema.String),
  },
  success: AppMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const withServer = yield* EnvironmentServices.makeWithServer;
      return (args) =>
        withServer(args.environmentId, (server) =>
          server
            .createThread({
              projectId: args.projectId,
              title: args.title,
              provider: args.provider,
              model: args.model,
              interactionMode: args.interactionMode,
              runtimeMode: args.runtimeMode,
            })
            .pipe(
              Effect.tap((threadId) =>
                args.initialPrompt && args.initialPrompt.trim().length > 0
                  ? server
                      .sendMessage({
                        threadId,
                        text: args.initialPrompt.trim(),
                        provider: args.provider,
                        model: args.model,
                      })
                      .pipe(Effect.ignore)
                  : Effect.void,
              ),
              Effect.match({
                onSuccess: (threadId) =>
                  AppMessage.SucceededCreateThread({
                    thread: { environmentId: args.environmentId, threadId },
                  }),
                onFailure: (error) =>
                  AppMessage.FailedCommand({ message: T3Server.t3ServerErrorText(error) }),
              }),
            ),
        );
    }),
  );
}

export const ThreadAction = Schema.Literals([
  "settle",
  "unsettle",
  "archive",
  "unarchive",
  "pin",
  "unpin",
  "snooze",
  "unsnooze",
  "markUnread",
]);
export type ThreadAction = typeof ThreadAction.Type;

/** One server write on a thread; a failure surfaces as App's error banner. */
export class RunThreadAction extends Command.Service<RunThreadAction>()("t3/RunThreadAction", {
  args: {
    thread: ScopedThreadRef,
    action: ThreadAction,
    /** The route to reopen the thread from once it succeeds. */
    reopenFrom: Schema.optional(Schema.String),
  },
  success: Schema.Union([AppMessage, Component.Noop]),
  // Settling shows at once; the shell's next push confirms it.
  optimistic: ({ thread, action }) =>
    action === "settle" || action === "unsettle"
      ? [
          LiveShells.patch({ environmentId: thread.environmentId }, (shell) => ({
            ...shell,
            threads: shell.threads.map((t) =>
              t.id === thread.threadId
                ? action === "settle"
                  ? { ...t, settled: true, snoozedUntil: null }
                  : { ...t, settled: false, settledAt: null }
                : t,
            ),
          })),
        ]
      : [],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const withServer = yield* EnvironmentServices.makeWithServer;
      const toaster = yield* Toaster;
      return ({ thread, action, reopenFrom }) => {
        const { threadId, environmentId } = thread;
        return withServer(environmentId, (server) => {
          const write = {
            settle: () => server.settleThread(threadId),
            unsettle: () => server.unsettleThread(threadId),
            archive: () => server.archiveThread(threadId),
            unarchive: () => server.unarchiveThread(threadId),
            pin: () => server.setPinnedThread({ threadId, pinned: true }),
            unpin: () => server.setPinnedThread({ threadId, pinned: false }),
            snooze: () => server.snoozeThread({ threadId, durationHours: 4 }),
            unsnooze: () => server.unsnoozeThread(threadId),
            markUnread: () => server.markThreadUnread(threadId),
          }[action];
          return write().pipe(
            Effect.matchEffect({
              onSuccess: (): Effect.Effect<AppMessage | Component.Noop> =>
                Effect.succeed(
                  reopenFrom === undefined
                    ? Component.noop
                    : AppMessage.UnarchivedThread({ thread, fromRoute: reopenFrom }),
                ),
              onFailure: (error): Effect.Effect<AppMessage | Component.Noop> => {
                if (action !== "settle") {
                  return Effect.succeed(
                    AppMessage.FailedCommand({ message: T3Server.t3ServerErrorText(error) }),
                  );
                }
                // apps/web: a refused settle toasts its reason, which client-runtime localizes.
                // The banner would clear at once, as the settle's rollback pushes the shells.
                const m = messagesFor(currentLocale());
                return toaster
                  .add({
                    id: `settle-failed:${environmentId}:${threadId}`,
                    type: "error",
                    title: m(msg("Failed to settle thread")),
                    description:
                      errorDisplayMessage(T3Server.t3ServerErrorCause(error), m) ??
                      m(msg("An error occurred.")),
                  })
                  .pipe(Effect.as(Component.noop));
              },
            }),
          );
        });
      };
    }),
  );
}

const WORKTREE_REMOVE_SCOPES = clientRpcRequiredScopes(WS_METHODS.vcsRemoveWorktree, undefined);

// apps/web: a Git failure shows its detail and reason, not its internal operation and folder.
const sidebarErrorReason = (error: SidebarApi.SidebarError) =>
  error._tag === "SidebarRequestError"
    ? (gitCommandErrorDetail(error.cause) ?? failureReason(error.cause))
    : error.message;

/**
 * apps/web's worktree cleanup on a thread delete, live or archived: `offer` finds the worktree
 * only the thread uses that this connection may remove, and `remove` removes it once the thread
 * is gone unless another thread joined it meanwhile. `remove` answers a failure to show, or null.
 */
export const makeWorktreeCleanup = Effect.gen(function* () {
  const services = yield* EnvironmentServices.EnvironmentServices;
  const rootSidebar = yield* SidebarApi.SidebarApi;
  const environments = yield* Environments.Environments;
  const withSidebar = <A, E>(
    environmentId: EnvironmentId,
    use: (api: SidebarApi.SidebarApi["Service"]) => Effect.Effect<A, E>,
  ): Effect.Effect<A, E> =>
    Effect.flatMap(services.primaryId, (primaryId) =>
      environmentId === primaryId
        ? use(rootSidebar)
        : Effect.provide(
            Effect.flatMap(Effect.service(SidebarApi.SidebarApi), use),
            services.get(environmentId),
          ),
    );
  const canRemoveWorktrees = (environmentId: EnvironmentId) =>
    environments.sessionGrants(environmentId).pipe(
      Effect.map(
        (grants) =>
          grants.authenticated &&
          WORKTREE_REMOVE_SCOPES.every((scope) => grants.scopes.includes(scope)),
      ),
      Effect.orElseSucceed(() => false),
    );
  const find = ({ environmentId, threadId }: ScopedThreadRef, deleted: ReadonlyArray<ThreadId>) =>
    withSidebar(environmentId, (api) => api.orphanedWorktree(threadId, deleted));
  const offered = Effect.fn("WorktreeCleanup.offered")(function* (
    environmentId: EnvironmentId,
    worktree: SidebarApi.OrphanedWorktree | null,
  ) {
    return worktree !== null &&
      !worktree.removedByServer &&
      (yield* canRemoveWorktrees(environmentId))
      ? worktree
      : null;
  });
  const remove = Effect.fn("WorktreeCleanup.remove")(function* (
    { environmentId, threadId }: ScopedThreadRef,
    worktree: SidebarApi.OrphanedWorktree,
    m: ReturnType<typeof messagesFor>,
  ) {
    const stillOrphaned = yield* withSidebar(environmentId, (api) =>
      api.worktreeStillOrphaned({
        threadId,
        path: worktree.path,
        removedThreadIds: worktree.removedThreadIds,
        archived: worktree.archived,
      }),
    );
    if (!stillOrphaned) return null;
    const path = formatWorktreePathForDisplay(worktree.path);
    const removeFailure = (message: string) => ({
      title: m(msg("Failed to delete worktree")),
      description: m(msg`Could not remove ${{ path }}. ${{ message }}`),
    });
    if (!(yield* canRemoveWorktrees(environmentId))) {
      return removeFailure(m(msg("This connection can no longer remove worktrees.")));
    }
    return yield* withSidebar(environmentId, (api) =>
      api.removeWorktree({ cwd: worktree.projectCwd, path: worktree.path }).pipe(
        Effect.matchEffect({
          onFailure: (error) => Effect.succeed(removeFailure(sidebarErrorReason(error))),
          onSuccess: () =>
            api.refreshVcsStatus(worktree.projectCwd).pipe(
              Effect.as(null),
              Effect.catch((error) =>
                Effect.succeed({
                  title: m(msg("Worktree deleted, but Git status refresh failed")),
                  description: sidebarErrorReason(error),
                }),
              ),
            ),
        }),
      ),
    );
  });
  return { find, offered, remove, withSidebar };
});

/** apps/web's requestThreadUnpinConfirmation: unpins once the viewer confirms. */
export class ConfirmUnpinThread extends Command.Service<ConfirmUnpinThread>()(
  "t3/ConfirmUnpinThread",
  {
    args: { thread: ScopedThreadRef, title: Schema.String, locale: Schema.String },
    success: Schema.Union([AppMessage, Component.Noop]),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const confirmations = yield* Confirmations;
      return Effect.fn("ConfirmUnpinThread")(function* ({ thread, title, locale }) {
        const m = messagesFor(locale);
        const confirmed = yield* confirmations.ask({
          title: m(msg`Unpin thread "${{ title }}"?`),
          description: m(msg("This will move the thread out of your pinned section.")),
          confirmLabel: m(msg({ context: "verb, unpin the thread" })`Unpin`),
        });
        return confirmed
          ? AppMessage.RequestedTogglePinThread({ thread, pinned: false })
          : Component.noop;
      });
    }),
  );
}

/** apps/web's worktree question before a delete. */
export const worktreeQuestion = (
  worktree: { readonly path: string },
  m: ReturnType<typeof messagesFor>,
) => ({
  title: m(msg("Delete the worktree too?")),
  description: [
    m(msg("This thread is the only one linked to this worktree:")),
    formatWorktreePathForDisplay(worktree.path),
  ].join("\n"),
  destructive: true,
});

/**
 * apps/web's thread delete: a worktree only this thread uses is offered for removal first, in
 * App's confirm dialog, and removed once the thread is gone. Cleanup failures toast on their own.
 * A batch deletes in order, and threads it already deleted no longer keep a worktree shared.
 */
export class DeleteThread extends Command.Service<DeleteThread>()("t3/DeleteThread", {
  args: { threads: Schema.Array(ScopedThreadRef), locale: Schema.String },
  success: Schema.Union([AppMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const withServer = yield* EnvironmentServices.makeWithServer;
      const cleanup = yield* makeWorktreeCleanup;
      const confirmations = yield* Confirmations;
      const toaster = yield* Toaster;
      const deleteOne = Effect.fn("DeleteThread.one")(function* (
        ref: ScopedThreadRef,
        deleted: ReadonlyArray<ThreadId>,
        m: ReturnType<typeof messagesFor>,
      ) {
        const { environmentId, threadId } = ref;
        const worktree = yield* cleanup.find(ref, deleted);
        const offered = yield* cleanup.offered(environmentId, worktree);
        const removeWorktree =
          offered !== null && (yield* confirmations.ask(worktreeQuestion(offered, m)));
        yield* cleanup.withSidebar(environmentId, (api) => api.stopSessionBeforeDelete(threadId));
        const failure = yield* withServer(environmentId, (server) =>
          server.deleteThread(threadId),
        ).pipe(
          Effect.match({
            onSuccess: () => null,
            onFailure: (error) =>
              AppMessage.FailedCommand({ message: T3Server.t3ServerErrorText(error) }),
          }),
        );
        if (failure === null) {
          yield* Effect.forEach(
            [threadId, ...(worktree?.removedThreadIds ?? [])],
            (id) => forgetThreadDetailsExpanded({ environmentId, threadId: id }),
            { discard: true },
          );
        }
        if (failure !== null || !removeWorktree || offered === null) return failure;
        const cleanupFailure = yield* cleanup.remove(ref, offered, m);
        if (cleanupFailure !== null) {
          yield* toaster.add({
            id: `worktree-cleanup:${offered.path}`,
            type: "error",
            ...cleanupFailure,
          });
        }
        return null;
      });
      return Effect.fn("DeleteThread")(function* ({ threads, locale }) {
        const m = messagesFor(locale);
        const deleted: Array<ScopedThreadRef> = [];
        let firstFailure: AppMessage | null = null;
        for (const thread of threads) {
          const failure = yield* deleteOne(
            thread,
            deleted
              .filter((ref) => ref.environmentId === thread.environmentId)
              .map((ref) => ref.threadId),
            m,
          );
          if (failure === null) deleted.push(thread);
          else firstFailure ??= failure;
        }
        return firstFailure ?? Component.noop;
      });
    }),
  );
}

export class ForkThread extends Command.Service<ForkThread>()("t3/ForkThread", {
  args: { thread: ScopedThreadRef },
  success: AppMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const withServer = yield* EnvironmentServices.makeWithServer;
      return ({ thread: { threadId, environmentId } }) =>
        withServer(environmentId, (server) =>
          server.forkThread(threadId).pipe(
            Effect.match({
              onSuccess: (forkedId) =>
                AppMessage.SucceededCreateThread({
                  thread: { environmentId, threadId: forkedId },
                }),
              onFailure: (error) =>
                AppMessage.FailedCommand({ message: T3Server.t3ServerErrorText(error) }),
            }),
          ),
        );
    }),
  );
}

/** Starts a thread on a checked-out pull request branch, in its worktree when there is one. */
export class LaunchCheckoutThread extends Command.Service<LaunchCheckoutThread>()(
  "t3/LaunchCheckoutThread",
  {
    args: {
      project: ScopedProjectRef,
      provider: ProviderInstanceId,
      model: Schema.String,
      branch: Schema.String,
      worktreePath: Schema.NullOr(Schema.String),
      prompt: Schema.String,
    },
    success: AppMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const root = yield* ComposerApi.ComposerApi;
      const services = yield* EnvironmentServices.EnvironmentServices;
      return ({
        project: { environmentId, projectId },
        provider,
        model,
        branch,
        worktreePath,
        prompt,
      }) => {
        // The pull request's project names the environment the checkout thread starts in.
        const launch = (composer: ComposerApi.ComposerApi["Service"]) =>
          composer.launchThread({
            projectId,
            provider,
            model,
            modelOptions: [],
            runtimeMode: "full-access",
            interactionMode: "default",
            workspace:
              worktreePath === null
                ? { type: "root", branch }
                : { type: "existing_worktree", worktreePath, branch },
            text: prompt,
            attachments: [],
            threadMentions: [],
          });
        return Effect.flatMap(services.primaryId, (primaryId) =>
          environmentId === primaryId
            ? launch(root)
            : Effect.provide(
                Effect.flatMap(Effect.service(ComposerApi.ComposerApi), launch),
                services.get(environmentId),
              ),
        ).pipe(
          Effect.match({
            onSuccess: (threadId) =>
              AppMessage.SucceededCreateThread({ thread: { environmentId, threadId } }),
            onFailure: (error) =>
              AppMessage.FailedCommand({ message: ComposerApi.composerErrorText(error) }),
          }),
        );
      };
    }),
  );
}

/** apps/web's palette toggle of the Labs boring sidebar: the client setting, as Labs saves it. */
export class SetBoringSidebar extends Command.Service<SetBoringSidebar>()("t3/SetBoringSidebar", {
  args: { enabled: Schema.Boolean },
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ enabled }) =>
        api.updateClientSettings({ boringSidebarEnabled: enabled }).pipe(Effect.as(Component.noop));
    }),
  );
}

/** The shared theme store (apps/web's keys) is the one source; App only asks it to change. */
export class UpdateTheme extends Command.Service<UpdateTheme>()("t3/UpdateTheme", {
  args: {
    appearanceMode: Schema.optional(ThemeMode),
    preference: Schema.optional(Schema.String),
  },
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ appearanceMode, preference }) =>
        api
          .updateThemeState({
            ...(appearanceMode ? { appearanceMode } : {}),
            ...(preference ? { preference } : {}),
          })
          .pipe(Effect.as(Component.noop));
    }),
  );
}

// apps/web's persisted terminal UI store, whole: this app reads and writes each thread's
// `terminalOpen` (see appState.ts) and its drawer, keeping every field apps/web wrote.
const TERMINAL_STORE_KEY = "t3code:terminal-state:v1";
const StoredRecord = Schema.Record(Schema.String, Schema.Unknown);
const emptyTerminalStore = () => emptyStore("terminal");

export { RightPanelStore, rightPanelStoreAtom } from "../panel/rightPanelStore.ts";

/** apps/web's terminal UI store, which holds whether each thread's terminal drawer is open. */
export const TerminalStore = UiAtom.share(
  storedAtom(TERMINAL_STORE_KEY, StoredRecord, emptyTerminalStore),
  { name: "TerminalStore", schema: StoredRecord },
);

/** Both stores as saved now, for the document key listener, which has no `reads`. */
const terminalNow = storedAtomSnapshot(TERMINAL_STORE_KEY, StoredRecord, emptyTerminalStore);
export const panelStoresNow = (): PanelStores => ({
  rightPanel: rightPanelNow(),
  terminal: terminalNow(),
});

// apps/web's SidebarProvider key, so both apps open with the sidebar as it was left.
/** Whether the sidebar is open on a wide window, as apps/web saves it. */
export const SidebarOpenPreference = UiAtom.share(
  storedAtom("chat_thread_sidebar_open", Schema.Boolean, () => true),
  { name: "SidebarOpenPreference", schema: Schema.Boolean },
);

/** The Router's index of the current history entry; 0 when this tab opened on it. */
const sessionIndex = () => {
  if (typeof window === "undefined") return 0;
  const state: unknown = window.history.state;
  if (typeof state !== "object" || state === null || !("effect/ui" in state)) return 0;
  const saved: unknown = state["effect/ui"];
  return typeof saved === "object" && saved !== null && "index" in saved
    ? Number(saved.index) || 0
    : 0;
};

/** apps/web's Escape on a page: back when this tab came from another entry, else home. */
export class BackInSession extends Command.Service<BackInSession>()("t3/BackInSession", {
  args: {},
  success: Schema.Union([AppMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Router.Router,
      (router) => () =>
        Effect.suspend((): Effect.Effect<AppMessage | Component.Noop> =>
          sessionIndex() > 0
            ? router.back.pipe(Effect.as(Component.noop))
            : Effect.succeed(AppMessage.RequestedGoHome()),
        ),
    ),
  );
}
