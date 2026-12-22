import {
  MeituanOidcRpcError,
  UsageLimitSourceId,
  type MeituanOidcMutation,
  type MeituanOidcMutationResult,
  type MeituanOidcStatus,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { ServerBrowser } from "../preview/ServerBrowser.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { UsageLimitSources } from "../usage/UsageLimitSources.ts";
import { MeituanOidcService } from "./MeituanOidcService.ts";

const isMeituanOidcRpcError = Schema.is(MeituanOidcRpcError);
const OIDC_BROWSER_PROFILE = "meituan-oidc";

export interface MeituanOidcLoginServiceShape {
  readonly subscribe: Stream.Stream<MeituanOidcStatus>;
  readonly mutate: (
    input: MeituanOidcMutation,
    sessionId: string,
  ) => Effect.Effect<MeituanOidcMutationResult, MeituanOidcRpcError>;
}

export class MeituanOidcLoginService extends Context.Reference<MeituanOidcLoginServiceShape>(
  "t3/meituan/MeituanOidcLoginService",
  {
    defaultValue: () => ({
      subscribe: Stream.succeed({
        status: "unauthenticated" as const,
        modifiedAt: null,
        mis: null,
        error: null,
      }),
      mutate: () =>
        Effect.fail(
          new MeituanOidcRpcError({
            detail: "Meituan OIDC sign-in is not configured on this environment.",
          }),
        ),
    }),
  },
) {}

const make = Effect.gen(function* () {
  const browser = yield* ServerBrowser;
  const meituanOidc = yield* MeituanOidcService;
  const usageSources = yield* UsageLimitSources;
  const settings = yield* ServerSettingsService;
  const scope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);

  const readDiskStatus = (error: string | null = null) =>
    meituanOidc.readStatus.pipe(
      Effect.map((snapshot): MeituanOidcStatus => ({
        status: snapshot.authenticated ? "authenticated" : "unauthenticated",
        modifiedAt: snapshot.modifiedAt,
        mis: snapshot.mis,
        error,
      })),
    );

  const statusRef = yield* SubscriptionRef.make<MeituanOidcStatus>(yield* readDiskStatus());

  let activeSession:
    | {
        readonly sessionId: string;
        readonly threadId: string;
        readonly tabId: string;
        readonly done: Deferred.Deferred<void>;
        readonly cleanedUp: Deferred.Deferred<void>;
      }
    | undefined;

  const refreshMeituanOidcUsageSources = Effect.gen(function* () {
    const saved = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (!saved) return;
    for (const [id, source] of Object.entries(saved.usageLimitSources)) {
      if (source.enabled && source.kind === "http" && source.format === "meituanOidc") {
        yield* usageSources
          .refreshSource(UsageLimitSourceId.make(id))
          .pipe(Effect.ignoreCause({ log: true }));
      }
    }
  });

  const syncStatusFromDisk = (error: string | null = null) =>
    readDiskStatus(error).pipe(
      Effect.flatMap((next) =>
        SubscriptionRef.set(
          statusRef,
          activeSession ? { ...next, status: "signing_in" as const } : next,
        ),
      ),
    );

  const subscribe = Stream.unwrap(
    syncStatusFromDisk().pipe(Effect.as(SubscriptionRef.changes(statusRef))),
  );

  const mutate = Effect.fn("MeituanOidcLoginService.mutate")(
    function* (input: MeituanOidcMutation, sessionId: string) {
      if (input.action === "cancel") {
        const session = activeSession;
        if (
          session &&
          (input.threadId === undefined ||
            (session.threadId === input.threadId && session.sessionId === sessionId))
        ) {
          yield* Deferred.succeed(session.done, undefined);
          yield* Deferred.await(session.cleanedUp);
        }
        return null;
      }

      if (input.action === "refresh") {
        const refreshed = yield* meituanOidc.refreshRootSession.pipe(
          Effect.orElseSucceed(() => false),
        );
        if (refreshed) {
          yield* meituanOidc.syncMcmToken.pipe(Effect.ignoreCause({ log: true }));
          yield* refreshMeituanOidcUsageSources;
        }
        yield* syncStatusFromDisk();
        return null;
      }

      const saved = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
      if (saved && !saved.meituanIntegrationEnabled) {
        return yield* new MeituanOidcRpcError({
          detail: "Meituan integration is disabled on this environment.",
        });
      }

      if (activeSession) {
        return yield* new MeituanOidcRpcError({
          detail: "A Meituan OIDC sign-in is already in progress.",
        });
      }

      const child = yield* Scope.fork(scope);
      const oidcSession = yield* meituanOidc.startLoginSession.pipe(
        Scope.provide(child),
        Effect.onError(() => Scope.close(child, Exit.void)),
      );
      const tab = yield* browser
        .openPrivateTab(oidcSession.authorizeUrl, sessionId, OIDC_BROWSER_PROFILE)
        .pipe(
          Scope.provide(child),
          Effect.onError(() => Scope.close(child, Exit.void)),
        );
      const done = yield* Deferred.make<void>();
      const cleanedUp = yield* Deferred.make<void>();
      const session = {
        sessionId,
        threadId: tab.threadId,
        tabId: tab.tabId,
        done,
        cleanedUp,
      };
      activeSession = session;
      const before = yield* readDiskStatus();
      yield* SubscriptionRef.set(statusRef, {
        status: "signing_in",
        modifiedAt: before.modifiedAt,
        mis: before.mis,
        error: null,
      });

      const waitAndSync = oidcSession.waitForCompletion.pipe(
        Effect.flatMap((completed) =>
          completed
            ? Effect.gen(function* () {
                yield* meituanOidc.syncMcmToken.pipe(Effect.ignoreCause({ log: true }));
                yield* refreshMeituanOidcUsageSources;
              }).pipe(Effect.as(true))
            : Effect.succeed(false),
        ),
      );

      yield* waitAndSync.pipe(
        Effect.raceFirst(Deferred.await(done).pipe(Effect.as(false))),
        Effect.timeoutOption("10 minutes"),
        Effect.ensuring(
          Effect.gen(function* () {
            if (activeSession === session) activeSession = undefined;
            yield* Scope.close(child, Exit.void);
            yield* syncStatusFromDisk();
          }).pipe(Effect.ensuring(Deferred.succeed(cleanedUp, undefined))),
        ),
        Effect.ignoreCause({ log: true }),
        Effect.forkIn(scope),
      );

      return { threadId: tab.threadId, tabId: tab.tabId } satisfies MeituanOidcMutationResult;
    },
    lock.withPermits(1),
    Effect.mapError((error) =>
      isMeituanOidcRpcError(error)
        ? error
        : new MeituanOidcRpcError({
            detail:
              error instanceof Error && error.message.trim().length > 0
                ? error.message
                : "Could not start Meituan OIDC sign-in.",
          }),
    ),
  );

  return { subscribe, mutate } satisfies MeituanOidcLoginServiceShape;
});

export const layer = Layer.effect(MeituanOidcLoginService, make);
