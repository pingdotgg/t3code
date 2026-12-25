// Google Drive in Spaces: accounts, import, linked pages and when they sync. Timers exist only
// while Drive is on and a link needs them.
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import * as C from "@t2code/contracts/spaces";
import * as KeyedLock from "@t2code/shared/KeyedLock";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SpacesService from "../SpacesService.ts";
import { pageElements } from "./doc/blocks.ts";
import * as GoogleAuth from "./google/GoogleAuth.ts";
import * as GoogleClient from "./google/GoogleClient.ts";
import { makeImport } from "./Import.ts";
import { driveElementText } from "./merge/Element.ts";
import { resolvedBaseEntry } from "./merge/Merge.ts";
import * as DriveStoreSql from "./store/DriveStoreSql.ts";
import { makeSync, type CycleOutcome } from "./Sync.ts";
import {
  GoogleDriveClient,
  type DriveElement,
  type DriveStoredAccount,
  type DriveStoreError,
  type GoogleApiError,
} from "./types.ts";
import * as Workspace from "./Workspace.ts";

const DEBOUNCE = "10 seconds";
const POLL_TICK = "30 seconds";
const POLL_TICK_MS = 30_000;
const IDLE_POLL_MS = 5 * 60_000;
const MAX_RETRY_MS = 5 * 60_000;
/** Failures that will not fix themselves, before a link pauses. */
const MAX_FAILURES = 5;
/** One failure can be a blip; after this many in a row the link no longer reads as synced. */
const VISIBLE_FAILURES = 2;
/** Cycles run at once when every link catches up, to stay inside Google's quota. */
const CATCH_UP_CONCURRENCY = 3;
const MAX_CHANGE_PAGES = 50;

type DriveFailure = C.SpaceDriveError | C.SpaceServiceError;
type Result = Effect.Effect<C.SpaceDriveLinkResult, DriveFailure>;

export class SpacesDrive extends Context.Service<
  SpacesDrive,
  {
    readonly status: (
      input: C.SpaceDriveStatusInput,
    ) => Effect.Effect<C.SpaceDriveStatus, DriveFailure>;
    readonly configureApp: (
      input: C.SpaceDriveConfigureAppInput,
    ) => Effect.Effect<C.SpaceDriveStatus, DriveFailure>;
    readonly clearApp: (
      input: C.SpaceDriveStatusInput,
    ) => Effect.Effect<C.SpaceDriveStatus, DriveFailure>;
    readonly disconnectAccount: (
      input: C.SpaceDriveDisconnectAccountInput,
    ) => Effect.Effect<C.SpaceDriveStatus, DriveFailure>;
    readonly importStart: (
      input: C.SpaceDriveImportStartInput,
      caller: string,
      /** Whether this caller may connect an account that is not connected yet. */
      managesAccounts: boolean,
    ) => Stream.Stream<C.SpaceDriveImportEvent, DriveFailure>;
    readonly submitCallback: (
      input: C.SpaceDriveSubmitCallbackInput,
      caller: string,
    ) => Effect.Effect<void, DriveFailure>;
    readonly subscribeLink: (
      input: C.SpaceDriveLinkInput,
    ) => Stream.Stream<C.SpaceDriveLinkResult, DriveFailure>;
    readonly syncNow: (input: C.SpaceDriveLinkInput) => Result;
    readonly pause: (input: C.SpaceDriveLinkInput) => Result;
    readonly resume: (input: C.SpaceDriveResumeInput) => Result;
    readonly stop: (input: C.SpaceDriveLinkInput) => Result;
    readonly listConflicts: (
      input: C.SpaceDriveLinkInput,
    ) => Effect.Effect<C.SpaceDriveConflictsResult, DriveFailure>;
    readonly resolveConflict: (input: C.SpaceDriveResolveConflictInput) => Result;
  }
>()("t2/spaces/drive/DriveService/SpacesDrive") {}

const fail = (reason: C.SpaceDriveError["reason"]) => new C.SpaceDriveError({ reason });

/** Storage and Google failures as the client sees them; neither carries its cause. */
const api = <A, R>(
  effect: Effect.Effect<A, DriveFailure | DriveStoreError | GoogleApiError, R>,
): Effect.Effect<A, DriveFailure, R> =>
  effect.pipe(
    Effect.catchTags({
      DriveStoreError: () => Effect.fail(fail("storage")),
      GoogleApiError: (error) =>
        Effect.fail(fail(error.reason === "rate_limited" ? "rate_limited" : "unavailable")),
    }),
  );

const conflictVersion = (element: DriveElement | null) =>
  element && {
    text: C.clipUtf16(driveElementText(element), C.SPACE_DRIVE_LIMITS.maxConflictTextChars),
  };

const make = Effect.gen(function* () {
  const spaces = yield* SpacesService.SpacesService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const auth = yield* GoogleAuth.GoogleAuth;
  const google = yield* GoogleDriveClient;
  const serviceScope = yield* Effect.scope;
  const environmentId = yield* identity.getEnvironmentId;
  const store = DriveStoreSql.make(spaces.database);
  const workspace = yield* Workspace.make(spaces, secrets, environmentId);

  const enabled = settings.getSettings.pipe(
    Effect.map((current) => current.spacesEnabled && current.googleDriveEnabled),
    Effect.orElseSucceed(() => false),
  );
  const confirmed = new Map<C.SpacePageId, C.SpaceDriveDeletionGuard>();
  const sync = makeSync({ store, auth, google, workspace, enabled, confirmed });
  const importer = makeImport({ store, google, workspace, sync });

  const locks = yield* KeyedLock.make<C.SpacePageId>();
  const changed = yield* PubSub.unbounded<C.SpacePageId>();
  const viewers = new Map<C.SpacePageId, number>();
  const running = new Set<C.SpacePageId>();
  /** The page revision each link last synced, so the server's own write does not start a cycle. */
  const syncedRevisions = new Map<C.SpacePageId, number>();
  const failures = new Map<
    C.SpacePageId,
    {
      readonly attempts: number;
      readonly permanent: number;
      readonly retryAt: number;
      readonly error?: C.SpaceDriveError["reason"] | undefined;
    }
  >();
  /** Change checks failed in a row, so Doc edits are not being heard of. */
  const pollFailures = new Map<C.SpaceDriveAccountId, number>();
  const polledAt = new Map<C.SpaceDriveAccountId, number>();

  const publish = (pageId: C.SpacePageId) => Effect.asVoid(PubSub.publish(changed, pageId));
  const publishLinks = (accountId?: C.SpaceDriveAccountId) =>
    Effect.flatMap(store.listLinks, (links) =>
      Effect.forEach(
        links.filter((link) => accountId === undefined || link.accountId === accountId),
        (link) => publish(link.pageId),
        { discard: true },
      ),
    );
  const forget = (pageId: C.SpacePageId) => {
    failures.delete(pageId);
    syncedRevisions.delete(pageId);
    confirmed.delete(pageId);
  };
  const quietly = <A, E, R>(effect: Effect.Effect<A, E, R>, message: string) =>
    effect.pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.logWarning(message),
      ),
    );

  const syncOne = (pageId: C.SpacePageId) =>
    quietly(
      locks.withLock(
        pageId,
        Effect.gen(function* () {
          const link = yield* store.getLink(pageId);
          if (!(yield* enabled) || !link) return;
          running.add(pageId);
          yield* publish(pageId);
          const outcome: CycleOutcome = yield* sync.cycle(pageId).pipe(
            Effect.ensuring(
              Effect.suspend(() => {
                running.delete(pageId);
                return publish(pageId);
              }),
            ),
          );
          if (outcome.kind === "done") {
            failures.delete(pageId);
            pollFailures.delete(link.accountId);
            if (outcome.pageRevision !== undefined)
              syncedRevisions.set(pageId, outcome.pageRevision);
          } else {
            const previous = failures.get(pageId);
            const attempts = (previous?.attempts ?? 0) + 1;
            const permanent = (previous?.permanent ?? 0) + (outcome.permanent ? 1 : 0);
            if (permanent >= MAX_FAILURES) {
              failures.delete(pageId);
              yield* store.setPause(pageId, { reason: "sync_failed", guard: null });
            } else {
              const wait = Math.min(POLL_TICK_MS * 2 ** (attempts - 1), MAX_RETRY_MS);
              const retryAt = (yield* Clock.currentTimeMillis) + wait;
              failures.set(pageId, { attempts, permanent, retryAt, error: outcome.error });
            }
          }
          yield* publish(pageId);
        }),
      ),
      "Google Drive sync of a page failed.",
    );

  const pollAccount = Effect.fnUntraced(function* (account: DriveStoredAccount) {
    const { accountId } = account;
    const links = yield* store.listLinks;
    let token =
      account.changesPageToken ?? (yield* sync.withToken(accountId, google.changesStartToken));
    const files = new Set<C.SpaceDriveFileId>();
    for (let page = 0; page < MAX_CHANGE_PAGES; page++) {
      const from = token;
      const result = yield* sync.withToken(accountId, (access) => google.changes(access, from));
      for (const change of result.changes) files.add(change.fileId);
      token = result.nextPageToken ?? result.newStartPageToken ?? from;
      if (result.nextPageToken === undefined) break;
    }
    for (const link of links)
      if (link.accountId === accountId && files.has(link.fileId)) yield* syncOne(link.pageId);
    if (account.changesPageToken !== token) yield* store.setChangesToken(accountId, token);
    if (pollFailures.delete(accountId)) yield* publishLinks(accountId);
  });

  const poll = Effect.gen(function* () {
    const links = (yield* store.listLinks).filter((link) => link.pauseReason === null);
    const now = yield* Clock.currentTimeMillis;
    for (const account of yield* store.listAccounts) {
      const own = links.filter((link) => link.accountId === account.accountId);
      if (account.needsReconnect || own.length === 0) continue;
      const watched = own.some((link) => viewers.has(link.pageId));
      const last = polledAt.get(account.accountId);
      if (!watched && last !== undefined && now - last < IDLE_POLL_MS) continue;
      polledAt.set(account.accountId, now);
      const { accountId } = account;
      yield* pollAccount(account).pipe(
        Effect.catchTags({
          SpaceDriveError: (error) =>
            error.reason === "reconnect_required"
              ? store.setNeedsReconnect(accountId).pipe(Effect.andThen(publishLinks(accountId)))
              : Effect.fail(error),
        }),
        Effect.tapError(() => {
          pollFailures.set(accountId, (pollFailures.get(accountId) ?? 0) + 1);
          return publishLinks(accountId);
        }),
        (effect) => quietly(effect, "Google Drive change check failed."),
      );
    }
    for (const [pageId, failure] of failures) if (failure.retryAt <= now) yield* syncOne(pageId);
  });

  // The sync timers and page watcher, alive only while there is something to sync.
  let runner: Scope.Closeable | null = null;
  const runnerLock = yield* Semaphore.make(1);

  const startRunner = Effect.gen(function* () {
    const scope = yield* Scope.fork(serviceScope);
    const debounces = yield* FiberMap.make<C.SpacePageId>().pipe(Scope.provide(scope));
    const soon = (pageId: C.SpacePageId) =>
      FiberMap.run(
        debounces,
        pageId,
        // The cycle runs apart from the debounce, so more typing cannot interrupt it mid-write.
        Effect.sleep(DEBOUNCE).pipe(
          Effect.andThen(Effect.forkIn(syncOne(pageId), scope)),
          Effect.asVoid,
        ),
      );
    const onEvent = Effect.fnUntraced(function* (event: C.SpacePageChangeEvent) {
      const links = yield* store.listLinks;
      // At start, and after missing events: catch up without waiting.
      if (event.type === "resync") {
        yield* Effect.forEach(
          links.filter((link) => link.pauseReason === null || link.pauseReason === "page_trashed"),
          (link) => syncOne(link.pageId),
          { concurrency: CATCH_UP_CONCURRENCY, discard: true },
        ).pipe(Effect.forkIn(scope));
        return;
      }
      const linked = new Set(links.map((link) => link.pageId));
      for (const change of event.pages) {
        if (!linked.has(change.id)) continue;
        const synced = syncedRevisions.get(change.id);
        if (!change.removed && synced !== undefined && change.bodyRevision <= synced) continue;
        yield* soon(change.id);
      }
    });
    // Subscribing again starts with `resync`, which catches up on what a failure missed.
    yield* spaces
      .subscribePageChanges({ environmentId })
      .pipe(
        Stream.runForEach(onEvent),
        (effect) => quietly(effect, "Google Drive stopped watching page edits."),
        Effect.andThen(Effect.sleep(POLL_TICK)),
        Effect.forever,
        Effect.forkIn(scope),
      );
    yield* Effect.sleep(POLL_TICK).pipe(
      Effect.andThen(quietly(poll, "Google Drive change check failed.")),
      Effect.forever,
      Effect.forkIn(scope),
    );
    return scope;
  });

  const reconcile = runnerLock
    .withPermits(1)(
      Effect.gen(function* () {
        const wanted =
          (yield* enabled) &&
          (yield* store.listLinks).some(
            (link) => link.pauseReason === null || link.pauseReason === "page_trashed",
          );
        if (wanted && !runner) runner = yield* startRunner;
        else if (!wanted && runner) {
          const scope = runner;
          runner = null;
          polledAt.clear();
          failures.clear();
          pollFailures.clear();
          syncedRevisions.clear();
          yield* Scope.close(scope, Exit.void);
        }
      }),
    )
    .pipe((effect) => quietly(effect, "Google Drive sync could not start."));

  const settingsChanges = yield* settings.subscribeChanges;
  yield* reconcile.pipe(
    Effect.andThen(Stream.runForEach(settingsChanges, () => reconcile)),
    Effect.forkScoped,
  );

  const admit = Effect.fnUntraced(function* (requested: EnvironmentId) {
    yield* spaces.checkAvailable(requested);
    if (!(yield* enabled)) return yield* fail("disabled");
  });

  const readStatus = Effect.gen(function* () {
    const links = yield* store.listLinks;
    const accounts = yield* store.listAccounts;
    return {
      enabled: yield* enabled,
      appConfigured: yield* auth.appConfigured,
      accounts: accounts.slice(0, C.SPACE_DRIVE_LIMITS.maxAccounts).map((account) => ({
        accountId: account.accountId,
        label: C.clipUtf16(account.label, C.SPACE_DRIVE_LIMITS.maxNameChars),
        needsReconnect: account.needsReconnect,
        linkCount: links.filter((link) => link.accountId === account.accountId).length,
      })),
    } satisfies C.SpaceDriveStatus;
  });

  const linkResult = Effect.fnUntraced(function* (pageId: C.SpacePageId) {
    const link = yield* store.getLink(pageId);
    if (!link) return { pageId, link: null } satisfies C.SpaceDriveLinkResult;
    const account = (yield* store.listAccounts).find((item) => item.accountId === link.accountId);
    // Without the app nothing can sync until it is added and, for another app, signed in again.
    const reconnect = account?.needsReconnect || (account && !(yield* auth.appConfigured));
    const failing =
      Math.max(failures.get(pageId)?.attempts ?? 0, pollFailures.get(link.accountId) ?? 0) >=
      VISIBLE_FAILURES;
    const conflictCount = (yield* store.listConflicts(pageId)).length;
    const base = yield* store.getBase(pageId);
    const localOnlyBlockIds = yield* workspace.readPage(pageId).pipe(
      Effect.map(({ blocks }) => pageElements(blocks, base).localOnlyBlockIds),
      // A trashed page has nothing to mark.
      Effect.orElseSucceed(() => []),
    );
    return {
      pageId,
      link: {
        pageId,
        accountId: link.accountId,
        fileId: link.fileId,
        webViewUrl: C.clipUtf16(link.webViewUrl, C.SPACE_DRIVE_LIMITS.maxUrlChars),
        // A link that is retrying is not paused: it can still be paused, and catches up by itself.
        state: reconnect
          ? "reconnect"
          : link.pauseReason !== null
            ? "paused"
            : running.has(pageId) || failing
              ? "syncing"
              : conflictCount > 0
                ? "conflict"
                : "synced",
        ...(link.pauseReason === null ? {} : { pauseReason: link.pauseReason }),
        ...(link.guard === null ? {} : { guard: link.guard }),
        conflictCount,
        lastSyncedAt: link.lastSyncedAt,
        localOnlyBlockIds: localOnlyBlockIds.slice(0, C.SPACE_DRIVE_LIMITS.maxLocalOnlyBlockIds),
      },
    } satisfies C.SpaceDriveLinkResult;
  });

  const requireLink = Effect.fnUntraced(function* (input: C.SpaceDriveLinkInput) {
    yield* admit(input.environmentId);
    const link = yield* store.getLink(input.pageId);
    if (!link) return yield* fail("link_not_found");
    return link;
  });

  const status = Effect.fn("SpacesDrive.status")(function* (input: C.SpaceDriveStatusInput) {
    yield* spaces.checkAvailable(input.environmentId);
    return yield* readStatus;
  }, api);

  const configureApp = Effect.fn("SpacesDrive.configureApp")(function* (
    input: C.SpaceDriveConfigureAppInput,
  ) {
    yield* admit(input.environmentId);
    yield* auth.configureApp({
      clientId: input.clientId,
      clientSecret: Redacted.make(input.clientSecret),
    });
    yield* publishLinks();
    return yield* readStatus;
  }, api);

  const clearApp = Effect.fn("SpacesDrive.clearApp")(function* (input: C.SpaceDriveStatusInput) {
    yield* spaces.checkAvailable(input.environmentId);
    yield* auth.clearApp;
    yield* publishLinks();
    return yield* readStatus;
  }, api);

  const disconnectAccount = Effect.fn("SpacesDrive.disconnectAccount")(function* (
    input: C.SpaceDriveDisconnectAccountInput,
  ) {
    yield* spaces.checkAvailable(input.environmentId);
    const { accountId } = input;
    if (!(yield* store.listAccounts).some((account) => account.accountId === accountId))
      return yield* fail("account_not_found");
    yield* auth.disconnect(accountId);
    yield* store.removeAccount(accountId);
    pollFailures.delete(accountId);
    for (const { pageId, accountId: owner } of yield* store.listLinks) {
      if (owner !== accountId) continue;
      yield* locks.withLock(
        pageId,
        Effect.gen(function* () {
          // Only a running link: reconnecting must not resume one paused for another reason.
          const link = yield* store.getLink(pageId);
          if (link?.pauseReason === null || link?.pauseReason === "page_trashed")
            yield* store.setPause(pageId, { reason: "account_disconnected", guard: null });
        }),
      );
      forget(pageId);
      yield* publish(pageId);
    }
    yield* reconcile;
    return yield* readStatus;
  }, api);

  const runImport = Effect.fn("SpacesDrive.import")(function* (
    input: C.SpaceDriveImportStartInput,
    caller: string,
    managesAccounts: boolean,
    emit: (event: C.SpaceDriveImportEvent) => Effect.Effect<void>,
  ) {
    yield* admit(input.environmentId);
    const { reconnectAccountId } = input;
    // A disconnected account has no row left, but its links still name it.
    if (
      reconnectAccountId !== undefined &&
      !(yield* store.listAccounts).some((account) => account.accountId === reconnectAccountId) &&
      !(yield* store.listLinks).some((link) => link.accountId === reconnectAccountId)
    )
      return yield* fail("account_not_found");
    let reconnected = reconnectAccountId !== undefined;
    /** Lists the account as soon as its grant exists, so it can always be disconnected. */
    const record = Effect.fnUntraced(
      function* ({ accountId, label }: GoogleAuth.GoogleSignIn) {
        const accounts = yield* store.listAccounts;
        const known = accounts.find((account) => account.accountId === accountId);
        // Adding an account needs the scope that removing one does.
        const refused =
          known === undefined &&
          (!managesAccounts
            ? "account_not_found"
            : accounts.length >= C.SPACE_DRIVE_LIMITS.maxAccounts && "account_limit");
        if (refused) {
          yield* auth.disconnect(accountId);
          return yield* fail(refused);
        }
        if (known?.needsReconnect) reconnected = true;
        yield* store
          .saveAccount({
            accountId,
            label,
            needsReconnect: false,
            changesPageToken: known?.changesPageToken ?? null,
          })
          .pipe(
            Effect.onError(() => (known ? Effect.void : Effect.ignore(auth.disconnect(accountId)))),
          );
      },
      Effect.catchTags({ DriveStoreError: () => Effect.fail(fail("storage")) }),
    );
    const attempt = yield* auth.begin({ caller, reconnectAccountId, record });
    yield* emit({
      type: "authorization",
      attemptId: attempt.attemptId,
      authorizationUrl: attempt.authorizationUrl,
      expiresAt: attempt.expiresAt,
    });
    const signedIn = yield* attempt.result;
    yield* admit(input.environmentId);
    const { accountId } = signedIn;
    const account = (yield* store.listAccounts).find((item) => item.accountId === accountId);
    if (account && account.changesPageToken === null)
      yield* store.setChangesToken(
        accountId,
        yield* sync.withToken(accountId, google.changesStartToken),
      );
    // Only the links that could not sync until now; the others are already up to date.
    const resumed = (yield* store.listLinks).filter(
      (link) =>
        link.accountId === accountId &&
        (reconnected || link.pauseReason === "account_disconnected"),
    );
    for (const link of resumed)
      if (link.pauseReason === "account_disconnected")
        yield* store.setPause(link.pageId, { reason: null, guard: null });

    const results: Array<C.SpaceDriveImportFileResult> = [];
    const fileIds = signedIn.fileIds.slice(0, C.SPACE_DRIVE_LIMITS.maxImportFiles);
    for (const [index, fileId] of fileIds.entries()) {
      // Turning Drive off stops an import between files.
      yield* admit(input.environmentId);
      const result = yield* importer.importFile({
        accountId,
        spaceId: input.spaceId,
        fileId,
        keepInSync: input.keepInSync,
        started: (name) => emit({ type: "progress", index, total: fileIds.length, name }),
      });
      results.push(result);
      if (result.pageId !== undefined) yield* publish(result.pageId);
    }
    for (const fileId of signedIn.fileIds.slice(fileIds.length))
      results.push(yield* importer.overLimit({ accountId, fileId }));
    yield* reconcile;
    // In the background: the import is done, and catching up can take minutes.
    for (const link of resumed) forget(link.pageId);
    yield* Effect.forEach(resumed, (link) => syncOne(link.pageId), {
      concurrency: CATCH_UP_CONCURRENCY,
      discard: true,
    }).pipe(Effect.forkIn(serviceScope));
    yield* emit({ type: "completed", accountId, results });
  });

  const importStart = (
    input: C.SpaceDriveImportStartInput,
    caller: string,
    managesAccounts: boolean,
  ) =>
    Stream.callback<C.SpaceDriveImportEvent, DriveFailure>((queue) =>
      runImport(input, caller, managesAccounts, (event) =>
        Effect.asVoid(Queue.offer(queue, event)),
      ).pipe(
        Effect.scoped,
        api,
        // A cancelled import may already have made linked pages.
        Effect.ensuring(reconcile),
        Effect.matchCauseEffect({
          onFailure: (cause) => Queue.failCause(queue, cause),
          onSuccess: () => Queue.end(queue),
        }),
      ),
    );

  const submitCallback = Effect.fn("SpacesDrive.submitCallback")(function* (
    input: C.SpaceDriveSubmitCallbackInput,
    caller: string,
  ) {
    yield* admit(input.environmentId);
    yield* auth.submitCallback({
      caller,
      attemptId: input.attemptId,
      callbackUrl: input.callbackUrl,
    });
  }, api);

  const subscribeLink = (input: C.SpaceDriveLinkInput) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const { pageId } = input;
        yield* admit(input.environmentId);
        const subscription = yield* PubSub.subscribe(changed);
        yield* Effect.acquireRelease(
          Effect.sync(() => viewers.set(pageId, (viewers.get(pageId) ?? 0) + 1)),
          () =>
            Effect.sync(() => {
              const left = (viewers.get(pageId) ?? 1) - 1;
              if (left > 0) viewers.set(pageId, left);
              else viewers.delete(pageId);
            }),
        );
        // An opened page catches up at once.
        if (runner) yield* Effect.forkIn(syncOne(pageId), runner);
        const result = api(linkResult(pageId));
        return Stream.concat(
          Stream.fromEffect(result),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((id) => id === pageId),
            Stream.mapEffect(() => result),
          ),
        ).pipe(Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)));
      }),
    );

  const syncNow = Effect.fn("SpacesDrive.syncNow")(function* (input: C.SpaceDriveLinkInput) {
    yield* requireLink(input);
    yield* syncOne(input.pageId);
    const error = failures.get(input.pageId)?.error;
    if (error !== undefined) return yield* fail(error);
    return yield* linkResult(input.pageId);
  }, api);

  const pause = Effect.fn("SpacesDrive.pause")(function* (input: C.SpaceDriveLinkInput) {
    yield* requireLink(input);
    yield* locks.withLock(
      input.pageId,
      store.setPause(input.pageId, { reason: "user", guard: null }),
    );
    forget(input.pageId);
    yield* publish(input.pageId);
    yield* reconcile;
    return yield* linkResult(input.pageId);
  }, api);

  const resume = Effect.fn("SpacesDrive.resume")(function* (input: C.SpaceDriveResumeInput) {
    const link = yield* requireLink(input);
    forget(input.pageId);
    if (input.confirmDeletions && link.pauseReason === "mass_deletion" && link.guard)
      confirmed.set(input.pageId, link.guard);
    yield* locks.withLock(
      input.pageId,
      store.setPause(input.pageId, { reason: null, guard: null }),
    );
    yield* reconcile;
    yield* syncOne(input.pageId);
    return yield* linkResult(input.pageId);
  }, api);

  const stop = Effect.fn("SpacesDrive.stop")(function* (input: C.SpaceDriveLinkInput) {
    yield* requireLink(input);
    yield* locks.withLock(input.pageId, store.deleteLink(input.pageId));
    forget(input.pageId);
    yield* publish(input.pageId);
    yield* reconcile;
    return yield* linkResult(input.pageId);
  }, api);

  const listConflicts = Effect.fn("SpacesDrive.listConflicts")(function* (
    input: C.SpaceDriveLinkInput,
  ) {
    yield* requireLink(input);
    const conflicts = yield* store.listConflicts(input.pageId);
    return {
      pageId: input.pageId,
      conflicts: conflicts.slice(0, C.SPACE_DRIVE_LIMITS.maxConflicts).map((conflict) => ({
        conflictId: conflict.conflictId,
        blockId: conflict.blockId,
        spaces: conflictVersion(conflict.spaces),
        google: conflictVersion(conflict.google),
        canKeepSpaces: conflict.canKeepSpaces,
      })),
    } satisfies C.SpaceDriveConflictsResult;
  }, api);

  const resolveConflict = Effect.fn("SpacesDrive.resolveConflict")(function* (
    input: C.SpaceDriveResolveConflictInput,
  ) {
    yield* requireLink(input);
    yield* locks.withLock(
      input.pageId,
      Effect.gen(function* () {
        const conflict = (yield* store.listConflicts(input.pageId)).find(
          (item) => item.conflictId === input.conflictId,
        );
        if (!conflict) return yield* fail("conflict_not_found");
        yield* store.resolveConflict({
          pageId: input.pageId,
          conflictId: conflict.conflictId,
          blockId: conflict.blockId,
          base: resolvedBaseEntry(conflict, input.keep),
        });
      }),
    );
    yield* syncOne(input.pageId);
    return yield* linkResult(input.pageId);
  }, api);

  return SpacesDrive.of({
    status,
    configureApp,
    clearApp,
    disconnectAccount,
    importStart,
    submitCallback,
    subscribeLink,
    syncNow,
    pause,
    resume,
    stop,
    listConflicts,
    resolveConflict,
  });
});

export const layer = Layer.effect(SpacesDrive, make).pipe(
  Layer.provide(GoogleAuth.layer),
  Layer.provide(GoogleClient.layer),
);
