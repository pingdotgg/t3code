import { Command, Component, Router, UiAtom } from "effect/ui";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { LiveShells } from "../../queries/LiveShells.ts";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ScopedProjectRef,
  ScopedThreadRef,
} from "@t3tools/contracts";

import { storedAtom, storedJson } from "../../lib/storage.ts";
import { ThemeMode } from "../../lib/theme.ts";
import * as ComposerApi from "../../services/ComposerApi.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import * as T3Server from "../../services/T3Server.ts";
import { AppRoute } from "../../routes.ts";
import { AppMessage } from "./appSchema.ts";

export class CheckAuth extends Command.Service<CheckAuth>()("t3/CheckAuth", {
  args: {},
  success: AppMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const server = yield* T3Server.T3Server;
      const router = yield* Router.Router;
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
          Effect.map((result) =>
            result._tag === "Authenticated"
              ? AppMessage.CheckedAuth({ authenticated: true, reason: "" })
              : AppMessage.CheckedAuth({ authenticated: false, reason: result.reason }),
          ),
        );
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
  "delete",
]);
export type ThreadAction = typeof ThreadAction.Type;

/** One server write on a thread; a failure surfaces as App's error banner. */
export class RunThreadAction extends Command.Service<RunThreadAction>()("t3/RunThreadAction", {
  args: {
    thread: ScopedThreadRef,
    action: ThreadAction,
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
      return ({ thread: { threadId, environmentId }, action }) =>
        withServer(environmentId, (server) => {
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
            delete: () => server.deleteThread(threadId),
          }[action];
          return write().pipe(
            Effect.match({
              onSuccess: () => Component.noop,
              onFailure: (error) =>
                AppMessage.FailedCommand({ message: T3Server.t3ServerErrorText(error) }),
            }),
          );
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

// apps/web's persisted right-panel store; this app reads and writes only each thread's `isOpen`,
// keeping every other field the React app wrote.
const RIGHT_PANEL_STORE_VERSION = 16;
const AnyRecord = Schema.Record(Schema.String, Schema.Unknown);
const rightPanelStore = storedJson("t3code:right-panel-state:v2", AnyRecord);

const recordOf = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};

export function loadRightPanelOpen(): Record<string, boolean> {
  const byThreadKey = recordOf(recordOf(rightPanelStore.readOr({}).state).byThreadKey);
  return Object.fromEntries(
    Object.entries(byThreadKey).flatMap(([key, entry]) =>
      recordOf(entry).isOpen === true ? [[key, true]] : [],
    ),
  );
}

export const PersistRightPanel = Command.make(
  "PersistRightPanel",
  { args: { threadKey: Schema.String, open: Schema.Boolean } },
  ({ threadKey, open }) =>
    Effect.gen(function* () {
      const store = recordOf(Option.getOrUndefined(yield* rightPanelStore.get));
      const state = recordOf(store.state);
      const byThreadKey = recordOf(state.byThreadKey);
      yield* rightPanelStore.set({
        ...store,
        state: {
          threadPanelVisibilityByThreadKey: {},
          ...state,
          byThreadKey: {
            ...byThreadKey,
            [threadKey]: { ...recordOf(byThreadKey[threadKey]), isOpen: open },
          },
        },
        version: store.version ?? RIGHT_PANEL_STORE_VERSION,
      });
      return Component.noop;
    }),
);

// apps/web's persisted terminal UI store; only each thread's `terminalOpen` is read and written.
const TERMINAL_STORE_VERSION = 4;
const terminalStore = storedJson("t3code:terminal-state:v1", AnyRecord);

export function loadTerminalOpen(): Record<string, boolean> {
  const byThreadKey = recordOf(recordOf(terminalStore.readOr({}).state).terminalUiStateByThreadKey);
  return Object.fromEntries(
    Object.entries(byThreadKey).flatMap(([key, entry]) =>
      recordOf(entry).terminalOpen === true ? [[key, true]] : [],
    ),
  );
}

export const PersistTerminalOpen = Command.make(
  "PersistTerminalOpen",
  { args: { threadKey: Schema.String, open: Schema.Boolean } },
  ({ threadKey, open }) =>
    Effect.gen(function* () {
      const store = recordOf(Option.getOrUndefined(yield* terminalStore.get));
      const state = recordOf(store.state);
      const byThreadKey = recordOf(state.terminalUiStateByThreadKey);
      yield* terminalStore.set({
        ...store,
        state: {
          ...state,
          terminalUiStateByThreadKey: {
            ...byThreadKey,
            [threadKey]: { ...recordOf(byThreadKey[threadKey]), terminalOpen: open },
          },
        },
        version: store.version ?? TERMINAL_STORE_VERSION,
      });
      return Component.noop;
    }),
);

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
