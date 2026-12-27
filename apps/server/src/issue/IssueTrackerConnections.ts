/**
 * Standalone issue trackers as Settings manages them: one credential per tracker account in the
 * secret store, and the per-project binding that puts an account's scope beside the project's
 * git-host issues. A tracker's first account predates accounts and has no id; each added one
 * gets its own. Disconnecting an account clears the bindings that pointed at it.
 */
import { CABRICODE_KIND } from "@cabricode/issue-tracker-cabricode/shared/issueUrl";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Semaphore from "effect/Semaphore";
import * as DateTime from "effect/DateTime";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueTrackerAccountId,
  IssueTrackerConnectionError,
  IssueTrackerKind,
  type IssueTrackerBindProjectInput,
  type IssueTrackerConnectInput,
  type IssueTrackerConnection,
  type IssueTrackerConnectionList,
} from "@t3tools/contracts/issue";
import {
  isStandaloneIssueTracker,
  type IssueTrackerCredential,
  type StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as IssueService from "./IssueService.ts";
import {
  encodeIssueTrackerCredential,
  issueTrackerSecretName,
  readIssueTrackerCredential,
} from "./IssueTrackerHostLive.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";

const decoder = new TextDecoder();

export class IssueTrackerConnections extends Context.Service<
  IssueTrackerConnections,
  {
    /** Every standalone tracker account, each probed against its stored credential, and the bindings. */
    readonly list: Effect.Effect<IssueTrackerConnectionList, IssueTrackerConnectionError>;
    /**
     * Vets the credential with the tracker and stores it only when the tracker accepts it. A null
     * token removes the stored one and unbinds every project that pointed at the account.
     */
    readonly connect: (
      input: IssueTrackerConnectInput,
    ) => Effect.Effect<IssueTrackerConnection, IssueTrackerConnectionError>;
    /** Binds a project to one of an account's scopes, or unbinds it with a null binding. */
    readonly bindProject: (
      input: IssueTrackerBindProjectInput,
    ) => Effect.Effect<void, IssueTrackerConnectionError>;
    /** Binds a project found on the linked cloud, unless it is bound or someone unbound it. */
    readonly bindDiscovered: (input: {
      readonly projectId: ProjectId;
      readonly scope: string;
    }) => Effect.Effect<void, IssueTrackerConnectionError>;
    /** Emits after each `bindProject`. */
    readonly bindingChanges: Stream.Stream<void>;
  }
>()("t3/issue/IssueTrackerConnections") {}

// Bindings have no row once removed, so the projects someone unbound are kept here.
const UNBOUND_PROJECTS_SECRET = "issue-tracker-unbound-projects";
const UnboundProjects = Schema.fromJsonString(Schema.Array(ProjectId));
const decodeUnboundProjects = Schema.decodeUnknownOption(UnboundProjects);
const encodeUnboundProjects = Schema.encodeSync(UnboundProjects);

const make = Effect.gen(function* () {
  const registry = yield* IssueTrackerRegistry.IssueTrackerRegistry;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
  // Account checks, credential writes, and removals run one at a time, so a removal cannot land
  // between a check and the write that relied on it.
  const accountLock = yield* Semaphore.make(1);
  const random = yield* SecureRandom.SecureRandom;
  // Primary accounts have no DB row, so track disconnects to reject stale probes.
  const primaryDisconnectEpochs = new Map<IssueTrackerKind, number>();

  const requireTracker = (
    tracker: IssueTrackerKind,
  ): Effect.Effect<StandaloneIssueTrackerApi, IssueTrackerConnectionError> =>
    registry.get(tracker).pipe(
      Effect.filterOrFail(
        (found): found is StandaloneIssueTrackerApi =>
          found !== null && isStandaloneIssueTracker(found),
        () =>
          new IssueTrackerConnectionError({
            tracker,
            reason: "unknown-tracker",
            detail: "This server has no such issue tracker.",
          }),
      ),
    );

  /** The kind an error about no tracker in particular is filed under. */
  const anyTracker = registry.standaloneKinds[0] ?? IssueTrackerKind.make("none");

  const secretFailure = (tracker: IssueTrackerKind, detail: string) => (cause: unknown) =>
    new IssueTrackerConnectionError({ tracker, reason: "failed", detail, cause });

  const accountFields = (accountId: IssueTrackerAccountId | null) =>
    accountId === null ? {} : { accountId };

  const disconnected = (
    api: StandaloneIssueTrackerApi,
    accountId: IssueTrackerAccountId | null,
  ): IssueTrackerConnection => ({
    ...api.standalone,
    ...accountFields(accountId),
    connected: false,
    account: null,
    detail: null,
    scopes: [],
  });

  const requireAccount = Effect.fn("IssueTrackerConnections.requireAccount")(function* (
    tracker: IssueTrackerKind,
    accountId: IssueTrackerAccountId | undefined,
  ) {
    if (accountId === undefined) return null;
    const saved = yield* bindings.listAccounts.pipe(
      Effect.mapError(secretFailure(tracker, "The saved accounts could not be read.")),
    );
    if (saved.some((account) => account.tracker === tracker && account.accountId === accountId))
      return accountId;
    return yield* new IssueTrackerConnectionError({
      tracker,
      reason: "failed",
      detail: "This account is not saved on the server.",
    });
  });

  /** The tracker's view of a stored credential; a refusal is status, not a failure. */
  const status = (
    api: StandaloneIssueTrackerApi,
    accountId: IssueTrackerAccountId | null,
    credential: IssueTrackerCredential,
  ) =>
    api.probeCredential(credential).pipe(
      Effect.map((probe): IssueTrackerConnection => ({
        ...api.standalone,
        ...accountFields(accountId),
        connected: true,
        account: probe.account,
        detail: null,
        ...(probe.workspace === undefined ? {} : { workspace: probe.workspace }),
        scopes: probe.scopes,
        fields: credential.fields,
      })),
      Effect.catch((error) =>
        Effect.succeed<IssueTrackerConnection>({
          ...api.standalone,
          ...accountFields(accountId),
          connected: true,
          account: null,
          detail: IssueService.trackerDetail(error),
          scopes: [],
          fields: credential.fields,
        }),
      ),
    );

  const current = (api: StandaloneIssueTrackerApi, accountId: IssueTrackerAccountId | null) =>
    readIssueTrackerCredential(secrets, api.kind, accountId).pipe(
      Effect.mapError(secretFailure(api.kind, "The stored credential could not be read.")),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed(disconnected(api, accountId)),
          onSome: (credential) => status(api, accountId, credential),
        }),
      ),
    );

  const list: IssueTrackerConnections["Service"]["list"] = Effect.all({
    trackers: registry.standalone.pipe(
      Effect.flatMap((trackers) =>
        Effect.forEach(trackers, (api) => current(api, null), { concurrency: 4 }),
      ),
    ),
    accounts: bindings.listAccounts.pipe(
      Effect.mapError(secretFailure(anyTracker, "The saved accounts could not be read.")),
      Effect.flatMap((accounts) =>
        registry.standalone.pipe(
          Effect.flatMap((standalone) =>
            Effect.forEach(
              accounts.flatMap((account) => {
                const api = standalone.find((tracker) => tracker.kind === account.tracker);
                return api === undefined ? [] : [{ api, accountId: account.accountId }];
              }),
              ({ api, accountId }) => current(api, accountId),
              { concurrency: 4 },
            ),
          ),
        ),
      ),
    ),
    bindings: bindings.list().pipe(
      // No single tracker is at fault; the first registered one carries the report.
      Effect.mapError(secretFailure(anyTracker, "The project bindings could not be read.")),
    ),
  }).pipe(
    Effect.map(({ trackers, accounts, bindings: bound }) => {
      const all = [...bound];
      return {
        trackers,
        accounts,
        bindings: Object.fromEntries(all.filter(([, binding]) => binding.accountId === undefined)),
        accountBindings: Object.fromEntries(
          all.filter(([, binding]) => binding.accountId !== undefined),
        ),
      };
    }),
  );

  const isUnreadableSecretError = (error: ServerSecretStore.SecretStoreError): boolean =>
    error._tag === "SecretStoreReadError" &&
    PlatformError.isPlatformError(error.cause) &&
    error.cause.reason._tag === "PermissionDenied";

  const disconnect = Effect.fn("IssueTrackerConnections.disconnect")(function* (
    api: StandaloneIssueTrackerApi,
    accountId: IssueTrackerAccountId | null,
  ) {
    const secretName = issueTrackerSecretName(api.kind, accountId);
    const previous = yield* secrets.get(secretName).pipe(
      Effect.catchIf(isUnreadableSecretError, () => Effect.succeed(null)),
      Effect.mapError(secretFailure(api.kind, "The stored credential could not be read.")),
    );
    const removeSecret = secrets
      .remove(secretName)
      .pipe(Effect.mapError(secretFailure(api.kind, "The credential could not be removed.")));
    // Bindings to an account nobody is signed into would only produce errors in every listing.
    const clearBindings = (keepAccount = false) =>
      bindings
        .removeAccount({ tracker: api.kind, accountId, keepAccount })
        .pipe(
          Effect.mapError(secretFailure(api.kind, "The project bindings could not be cleared.")),
        );
    if (previous !== null && Option.isNone(previous) && api.kind === CABRICODE_KIND) {
      const linked = yield* readIssueTrackerCredential(secrets, api.kind, accountId).pipe(
        Effect.mapError(secretFailure(api.kind, "The stored credential could not be read.")),
      );
      if (Option.isSome(linked)) {
        return yield* new IssueTrackerConnectionError({
          tracker: api.kind,
          reason: "failed",
          detail: "This machine's cloud link connects CabriCode. Unlink the machine to disconnect.",
        });
      }
    }
    if (previous === null) {
      // An unreadable credential cannot be restored, so clear bindings before removing it.
      // Keep an added account row until secret removal succeeds so a failed remove stays retryable.
      const savedBindings = yield* bindings.list().pipe(
        Effect.map((all) =>
          [...all].filter(
            ([, binding]) =>
              binding.tracker === api.kind && (binding.accountId ?? null) === accountId,
          ),
        ),
        Effect.mapError(secretFailure(api.kind, "The project bindings could not be cleared.")),
      );
      yield* clearBindings(true);
      yield* removeSecret.pipe(
        Effect.tapCause((removeCause) => {
          if (savedBindings.length === 0) return Effect.void;
          const restoreFailed = secretFailure(
            api.kind,
            "Could not remove the credential or restore project bindings.",
          );
          return Effect.gen(function* () {
            const updatedAt = DateTime.formatIso(yield* DateTime.now);
            for (const [projectId, binding] of savedBindings) {
              yield* bindings.set({ projectId, binding, updatedAt });
            }
          }).pipe(
            Effect.mapError((error) => restoreFailed(new AggregateError([removeCause, error]))),
          );
        }),
      );
      if (accountId !== null) {
        yield* clearBindings();
      }
    } else {
      yield* removeSecret;
      yield* clearBindings().pipe(
        Effect.tapCause((bindingCause) => {
          if (Option.isNone(previous)) return Effect.void;
          const restoreFailed = secretFailure(
            api.kind,
            "Could not clear project bindings or restore the credential. Reconnect this account.",
          );
          return secrets
            .set(secretName, previous.value)
            .pipe(
              Effect.mapError((error) => restoreFailed(new AggregateError([bindingCause, error]))),
            );
        }),
      );
    }
    if (accountId === null) {
      primaryDisconnectEpochs.set(api.kind, (primaryDisconnectEpochs.get(api.kind) ?? 0) + 1);
    }
  }, Effect.uninterruptible);

  /** Whether another of the tracker's accounts already holds this exact credential. */
  const heldElsewhere = Effect.fn("IssueTrackerConnections.heldElsewhere")(function* (
    api: StandaloneIssueTrackerApi,
    accountId: IssueTrackerAccountId | null,
    credential: IssueTrackerCredential,
  ) {
    const wanted = decoder.decode(encodeIssueTrackerCredential(credential));
    const saved = yield* bindings.listAccounts.pipe(
      Effect.mapError(secretFailure(api.kind, "The saved accounts could not be read.")),
    );
    const others = [
      null,
      ...saved
        .filter((account) => account.tracker === api.kind)
        .map((account) => account.accountId),
    ].filter((other) => other !== accountId);
    for (const other of others) {
      const stored = yield* secrets
        .get(issueTrackerSecretName(api.kind, other))
        .pipe(Effect.mapError(secretFailure(api.kind, "The stored credential could not be read.")));
      if (Option.isSome(stored) && decoder.decode(stored.value) === wanted) return true;
    }
    return false;
  });

  const connect: IssueTrackerConnections["Service"]["connect"] = Effect.fn(
    "IssueTrackerConnections.connect",
  )(function* (input) {
    const api = yield* requireTracker(input.tracker);
    const addAccount = input.addAccount === true;
    const token = input.token;
    if (token === null) {
      if (addAccount) {
        return yield* new IssueTrackerConnectionError({
          tracker: input.tracker,
          reason: "failed",
          detail: "A new account needs a credential.",
        });
      }
      const accountId = yield* accountLock.withPermits(1)(
        requireAccount(api.kind, input.accountId).pipe(
          Effect.tap((existing) => disconnect(api, existing)),
        ),
      );
      // A linked cloud takes over from a removed CabriCode key.
      return yield* current(api, accountId);
    }
    const wanted = api.standalone.credential.fields ?? [];
    const missing = wanted.find((field) => input.fields?.[field.key] === undefined);
    if (missing !== undefined) {
      return yield* new IssueTrackerConnectionError({
        tracker: input.tracker,
        reason: "rejected",
        detail: `${api.standalone.displayName} needs its ${missing.label.toLowerCase()} too.`,
      });
    }
    const credential: IssueTrackerCredential = {
      token,
      fields: Object.fromEntries(wanted.map((field) => [field.key, input.fields![field.key]!])),
    };
    const disconnectEpoch =
      input.accountId === undefined && !addAccount
        ? (primaryDisconnectEpochs.get(api.kind) ?? 0)
        : undefined;
    // The tracker is asked before the lock, so a slow probe never holds up other settings.
    const probed = yield* api.probeCredential(credential).pipe(
      Effect.mapError(
        (error) =>
          new IssueTrackerConnectionError({
            tracker: input.tracker,
            reason: error.reason === "unauthenticated" ? "rejected" : "failed",
            detail: IssueService.trackerDetail(error),
            cause: error,
          }),
      ),
    );
    const accountId = yield* accountLock.withPermits(1)(
      Effect.gen(function* () {
        const accountId = addAccount
          ? IssueTrackerAccountId.make(
              yield* random
                .uuidV4()
                .pipe(
                  Effect.mapError(secretFailure(api.kind, "The account could not be created.")),
                ),
            )
          : yield* requireAccount(api.kind, input.accountId);
        if (
          disconnectEpoch !== undefined &&
          (primaryDisconnectEpochs.get(api.kind) ?? 0) !== disconnectEpoch
        ) {
          return yield* new IssueTrackerConnectionError({
            tracker: input.tracker,
            reason: "failed",
            detail: "This account was disconnected while checking the credential.",
          });
        }
        if (yield* heldElsewhere(api, accountId, credential)) {
          return yield* new IssueTrackerConnectionError({
            tracker: input.tracker,
            reason: "failed",
            detail: "This credential is already connected as another account.",
          });
        }
        yield* secrets
          .set(
            issueTrackerSecretName(api.kind, accountId),
            encodeIssueTrackerCredential(credential),
          )
          .pipe(Effect.mapError(secretFailure(api.kind, "The credential could not be stored.")));
        if (addAccount && accountId !== null) {
          const createdAt = DateTime.formatIso(yield* DateTime.now);
          yield* bindings.addAccount({ tracker: api.kind, accountId, createdAt }).pipe(
            Effect.tapError(() =>
              Effect.ignore(secrets.remove(issueTrackerSecretName(api.kind, accountId))),
            ),
            Effect.mapError(secretFailure(api.kind, "The account could not be saved.")),
          );
        }
        return accountId;
      }),
    );
    return {
      ...api.standalone,
      ...accountFields(accountId),
      connected: true,
      account: probed.account,
      detail: null,
      ...(probed.workspace === undefined ? {} : { workspace: probed.workspace }),
      scopes: probed.scopes,
      fields: credential.fields,
    };
  });

  const changes = yield* PubSub.sliding<void>(1);

  const unboundProjects = secrets.get(UNBOUND_PROJECTS_SECRET).pipe(
    Effect.map((stored) =>
      stored.pipe(
        Option.flatMap((bytes) => decodeUnboundProjects(decoder.decode(bytes))),
        Option.getOrElse((): ReadonlyArray<ProjectId> => []),
      ),
    ),
    Effect.mapError(secretFailure(anyTracker, "The project bindings could not be read.")),
  );

  const bindProject: IssueTrackerConnections["Service"]["bindProject"] = Effect.fn(
    "IssueTrackerConnections.bindProject",
  )(function* (input) {
    if (input.binding === null) {
      // Older clients cannot see a project bound with an added account and offer it as unbound;
      // an unbind that does not name the binding's account leaves it alone.
      const current = (yield* bindings
        .list(input.projectId)
        .pipe(
          Effect.mapError(secretFailure(anyTracker, "The project bindings could not be read.")),
        )).get(input.projectId);
      if (current !== undefined && current.accountId !== input.accountId) return;
      const unbound = yield* unboundProjects;
      if (!unbound.includes(input.projectId)) {
        yield* secrets
          .set(
            UNBOUND_PROJECTS_SECRET,
            new TextEncoder().encode(encodeUnboundProjects([...unbound, input.projectId])),
          )
          .pipe(
            Effect.mapError(secretFailure(anyTracker, "The project binding could not be saved.")),
          );
      }
    } else {
      yield* requireAccount(
        (yield* requireTracker(input.binding.tracker)).kind,
        input.binding.accountId,
      );
    }
    // Unbinding names no tracker; the first registered one carries any report.
    const tracker = input.binding?.tracker ?? anyTracker;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    yield* bindings
      .set({ projectId: input.projectId, binding: input.binding, updatedAt })
      .pipe(Effect.mapError(secretFailure(tracker, "The project binding could not be saved.")));
    yield* PubSub.publish(changes, undefined);
  }, accountLock.withPermits(1));

  const bindDiscovered: IssueTrackerConnections["Service"]["bindDiscovered"] = Effect.fn(
    "IssueTrackerConnections.bindDiscovered",
  )(function* ({ projectId, scope }) {
    if ((yield* unboundProjects).includes(projectId)) return;
    const failed = secretFailure(CABRICODE_KIND, "The project binding could not be saved.");
    const bound = yield* bindings.list(projectId).pipe(Effect.mapError(failed));
    if (bound.has(projectId)) return;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    yield* bindings
      .set({ projectId, binding: { tracker: CABRICODE_KIND, scope }, updatedAt })
      .pipe(Effect.mapError(failed));
  }, accountLock.withPermits(1));

  return IssueTrackerConnections.of({
    list,
    connect,
    bindProject,
    bindDiscovered,
    bindingChanges: Stream.fromPubSub(changes),
  });
});

export const layer = Layer.effect(IssueTrackerConnections, make);
