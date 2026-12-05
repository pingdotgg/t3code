import * as NodeOS from "node:os";

import {
  RelayHostRequestHostView,
  RelayHostRequestStatus,
  RelayProtectedError,
  type RelayHostRequestReported,
} from "@t3tools/contracts/relay";
import {
  hostInviteDigest,
  hostKeyThumbprint,
  hostRequestAddressDigest,
  hostRequestWords,
  maskHostRequestAddress,
} from "@t3tools/shared/hostRequest";
import { normalizeRelayIssuer, RELAY_HOST_REQUEST_TYP } from "@t3tools/shared/relayJwt";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  CLOUD_ENDPOINT_CONFIRMED_ORIGIN,
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_HOST_REQUEST_SECRET,
  CLOUD_LINK_REVOKED,
  CLOUD_LINKED_USER_ID,
  CLOUD_MINT_PUBLIC_KEY,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
} from "./config.ts";
import { EnvironmentSigningKey } from "./environmentKeys.ts";
import { acquireServiceSelectionLock } from "./serviceSelectionLock.ts";

/**
 * T3 Connect host enrollment without an account credential on this machine. The CLI files a
 * request; the background server polls it with proofs signed by the environment key and links
 * once a signed-in device approves. See docs/internals/06_t3-connect.md.
 */

const INVITE_PATTERN = /^t3inv_[A-Za-z0-9_-]{43}$/u;
const ADDRESS_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

/** What this machine remembers about its request. No secret: the request ID confers nothing. */
export const LocalHostRequest = Schema.Struct({
  requestId: Schema.String,
  relayUrl: Schema.String,
  environmentId: Schema.String,
  hostKeyThumbprint: Schema.String,
  words: Schema.Array(Schema.String),
  maskedAddress: Schema.String,
  addressDigest: Schema.optionalKey(Schema.String),
  managedTunnelsEnabled: Schema.Boolean,
  status: RelayHostRequestStatus,
  expiresAt: Schema.String,
  updatedAt: Schema.String,
  /** The last reason linking failed after approval, for `t3 connect request status`. */
  lastError: Schema.NullOr(Schema.String),
});
export type LocalHostRequest = typeof LocalHostRequest.Type;
const LocalHostRequestJson = Schema.fromJsonString(LocalHostRequest);

export class HostEnrollmentInputError extends Schema.TaggedError<HostEnrollmentInputError>()(
  "HostEnrollmentInputError",
  { message: Schema.String },
) {}

/** The relay refused the call. `status` is the request's current state on a conflict. */
export class HostEnrollmentRefusedError extends Schema.TaggedError<HostEnrollmentRefusedError>()(
  "HostEnrollmentRefusedError",
  {
    code: Schema.String,
    reason: Schema.NullOr(Schema.String),
    status: Schema.NullOr(RelayHostRequestStatus),
    message: Schema.String,
  },
) {}

export class HostEnrollmentUnavailableError extends Schema.TaggedError<HostEnrollmentUnavailableError>()(
  "HostEnrollmentUnavailableError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

const APPROVAL_INACTIVE_MESSAGE =
  "This approval is no longer active on T3 Connect. Run `t3 connect --for <email>` to ask again.";

export const isActiveHostRequestStatus = (status: RelayHostRequestStatus): boolean =>
  status === "pending" || status === "approved";

/**
 * Classifies the local T3 Connect secret state so incomplete writes or unconfirmed managed
 * tunnels are never mistaken for a completed link.
 */
export const readLocalCloudLinkStatus = Effect.fn("cloud.host_enrollment.local_link_status")(
  function* () {
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const [linkedUser, credential, mintKey, revoked, runtimeConfig, confirmedOrigin] =
      yield* Effect.all([
        secrets.get(CLOUD_LINKED_USER_ID),
        secrets.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
        secrets.get(CLOUD_MINT_PUBLIC_KEY),
        secrets.get(CLOUD_LINK_REVOKED),
        secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG),
        secrets.get(CLOUD_ENDPOINT_CONFIRMED_ORIGIN),
      ]);
    if (Option.isSome(revoked)) return "none" as const;
    const hasAnyCore =
      Option.isSome(linkedUser) ||
      Option.isSome(credential) ||
      Option.isSome(mintKey) ||
      Option.isSome(runtimeConfig);
    if (!hasAnyCore) return "none" as const;
    const hasAllCore =
      Option.isSome(linkedUser) && Option.isSome(credential) && Option.isSome(mintKey);
    if (!hasAllCore) return "incomplete" as const;
    if (Option.isSome(runtimeConfig)) {
      return Option.isSome(confirmedOrigin)
        ? ("completed_managed" as const)
        : ("incomplete" as const);
    }
    return "completed_publish_only" as const;
  },
);

/**
 * True only after `CloudLink.applyRelayConfig` has persisted every secret needed for a usable
 * link, including confirmed managed-tunnel startup (`CLOUD_ENDPOINT_CONFIRMED_ORIGIN`) when
 * `requireManagedTunnelConfirmed` is true.
 */
export const hasCompletedLocalCloudLink = Effect.fn("cloud.host_enrollment.has_completed_link")(
  function* (requireManagedTunnelConfirmed: boolean) {
    const status = yield* readLocalCloudLinkStatus();
    return requireManagedTunnelConfirmed
      ? status === "completed_managed"
      : status === "completed_managed" || status === "completed_publish_only";
  },
);

/**
 * Maps a relay view to the local record update. While the relay still offers a recovery challenge,
 * local state stays active so the background enrollment worker finalizes `linked` only after
 * connector setup succeeds; without a challenge, `linked` requires completed local config.
 */
export const localUpdateForRelayView = (
  view: Pick<RelayHostRequestHostView, "status" | "expiresAt" | "challenge">,
  completedLocally: boolean,
): {
  readonly status: RelayHostRequestStatus;
  readonly expiresAt: string;
  readonly lastError?: string | null;
} => {
  if (view.status === "linked") {
    if (view.challenge !== null) return { status: "approved", expiresAt: view.expiresAt };
    if (completedLocally) return { status: "linked", expiresAt: view.expiresAt, lastError: null };
    return {
      status: "expired",
      expiresAt: view.expiresAt,
      lastError: APPROVAL_INACTIVE_MESSAGE,
    };
  }
  return { status: view.status, expiresAt: view.expiresAt };
};

export const validateHostRequestAddress = (
  address: string,
): Effect.Effect<string, HostEnrollmentInputError> =>
  ADDRESS_PATTERN.test(address.trim())
    ? Effect.succeed(address.trim())
    : Effect.fail(new HostEnrollmentInputError({ message: "Enter a valid email address." }));

export const validateInviteCode = (code: string): Effect.Effect<string, HostEnrollmentInputError> =>
  INVITE_PATTERN.test(code.trim())
    ? Effect.succeed(code.trim())
    : Effect.fail(
        new HostEnrollmentInputError({
          message:
            "The setup invite is not valid. It must look like t3inv_ followed by 43 characters.",
        }),
      );

const decodeLocal = Schema.decodeUnknownEffect(LocalHostRequestJson);
const encodeLocal = Schema.encodeEffect(LocalHostRequestJson);

const inProcessHostRequestLocks = new Map<string, Semaphore.Semaphore>();
const defaultHostRequestLock = Semaphore.makeUnsafe(1);

const inProcessLockFor = (key: string | undefined): Semaphore.Semaphore => {
  if (key === undefined) return defaultHostRequestLock;
  let lock = inProcessHostRequestLocks.get(key);
  if (lock === undefined) {
    lock = Semaphore.makeUnsafe(1);
    inProcessHostRequestLocks.set(key, lock);
  }
  return lock;
};

/** Serializes local host-request writes, disconnect cleanup, and activation across CLI and server processes. */
// Untraced: always runs inside traced `cloud.host_enrollment.*` or `cloud.cli.*` operations.
export const withHostRequestLock = Effect.fnUntraced(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const lockPath =
    typeof secrets.directory === "string" && secrets.directory.length > 0
      ? `${secrets.directory}/${CLOUD_HOST_REQUEST_SECRET}`
      : undefined;
  return yield* inProcessLockFor(lockPath).withPermits(1)(
    lockPath === undefined
      ? effect
      : Effect.acquireUseRelease(
          Effect.tryPromise({
            try: () => acquireServiceSelectionLock(lockPath),
            catch: (cause) =>
              new ServerSecretStore.SecretStorePersistError({
                resource: `secret ${CLOUD_HOST_REQUEST_SECRET}`,
                cause,
              }),
          }),
          () => effect,
          (release) => Effect.sync(release).pipe(Effect.ignore),
        ),
  );
});

export const readLocalHostRequest = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const bytes = yield* secrets.get(CLOUD_HOST_REQUEST_SECRET);
  if (Option.isNone(bytes)) return null;
  // A record this version cannot read is treated as absent, so a new request can replace it.
  return yield* decodeLocal(new TextDecoder().decode(bytes.value)).pipe(
    Effect.orElseSucceed(() => null),
  );
});

const writeLocalHostRequestUnlocked = Effect.fn("cloud.host_enrollment.write_local")(function* (
  record: LocalHostRequest,
) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const encoded = yield* encodeLocal(record).pipe(Effect.orDie);
  yield* secrets.set(CLOUD_HOST_REQUEST_SECRET, new TextEncoder().encode(encoded));
});

/** Removes the saved host request while the caller already holds `withHostRequestLock`. */
export const removeLocalHostRequestUnlocked = Effect.fn(
  "cloud.host_enrollment.remove_local_unlocked",
)(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const previous = yield* readLocalHostRequest;
  yield* secrets.remove(CLOUD_HOST_REQUEST_SECRET);
  return previous;
});

/** Atomically removes the saved host request so a concurrent poll cannot write it back. */
export const removeLocalHostRequest = Effect.fn("cloud.host_enrollment.remove_local")(function* () {
  return yield* withHostRequestLock(removeLocalHostRequestUnlocked());
});

const signHostProof = Effect.fn("cloud.host_enrollment.sign_proof")(function* (
  relayUrl: string,
  claims: Readonly<Record<string, unknown>>,
) {
  const signingKey = yield* EnvironmentSigningKey;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;
  const random = yield* SecureRandom.SecureRandom;
  const now = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
  return yield* signingKey
    .sign({
      typ: RELAY_HOST_REQUEST_TYP,
      payload: {
        iss: `t3-env:${environmentId}`,
        aud: normalizeRelayIssuer(relayUrl),
        sub: environmentId,
        jti: yield* random.uuidV4(),
        iat: now,
        exp: now + 5 * 60,
        environmentId,
        environmentPublicKey: signingKey.publicKey.trim(),
        ...claims,
      },
    })
    .pipe(Effect.orDie);
});

const decodeRelayError = HttpClientResponse.schemaBodyJson(RelayProtectedError);

/** Posts a signed proof and decodes the host view, bounding both headers and body decoding. */
const postHostProof = Effect.fn("cloud.host_enrollment.post")(
  function* (url: string, proof: string) {
    const http = yield* HttpClient.HttpClient;
    const response = yield* HttpClientRequest.post(url).pipe(
      HttpClientRequest.bodyJson({ proof }),
      Effect.flatMap(http.execute),
      withRelayClientTracing,
      Effect.mapError(
        (cause) =>
          new HostEnrollmentUnavailableError({
            message: "Could not reach T3 Connect. Check this machine's network connection.",
            cause,
          }),
      ),
    );
    if (response.status >= 200 && response.status < 300) {
      return yield* HttpClientResponse.schemaBodyJson(RelayHostRequestHostView)(response).pipe(
        Effect.mapError(
          (cause) =>
            new HostEnrollmentUnavailableError({
              message: "T3 Connect returned an unexpected response.",
              cause,
            }),
        ),
      );
    }
    const decoded = yield* decodeRelayError(response).pipe(Effect.option);
    if (response.status >= 500 || response.status === 408 || Option.isNone(decoded)) {
      return yield* new HostEnrollmentUnavailableError({
        message: `T3 Connect is unavailable (HTTP ${response.status}). Retry later.`,
      });
    }
    const error = decoded.value;
    return yield* new HostEnrollmentRefusedError({
      code: error.code,
      reason: "reason" in error && typeof error.reason === "string" ? error.reason : null,
      status: error._tag === "RelayHostRequestConflictError" ? error.status : null,
      message: error.message,
    });
  },
  Effect.timeout("15 seconds"),
  Effect.catchTags({
    TimeoutError: (cause) =>
      Effect.fail(
        new HostEnrollmentUnavailableError({
          message: "Could not reach T3 Connect. Check this machine's network connection.",
          cause,
        }),
      ),
  }),
);

/** What the machine says about itself. The approver sees it labeled as reported. */
export const hostReported = Effect.fn("cloud.host_enrollment.reported")(function* (
  version: string,
) {
  return {
    hostName: NodeOS.hostname().trim().slice(0, 128) || "unknown",
    platform: yield* HostProcess.Platform,
    arch: yield* HostProcess.Architecture,
    version: version.slice(0, 64),
  } satisfies RelayHostRequestReported;
});

/**
 * Files a request and remembers it locally. A retry with the same inputs gets the same
 * request back from the relay, so this is safe to run again.
 */
export const createHostRequest = Effect.fn("cloud.host_enrollment.create")(function* (input: {
  readonly relayUrl: string;
  readonly address: string;
  readonly inviteCode: string | null;
  readonly reported: RelayHostRequestReported;
}) {
  const address = yield* validateHostRequestAddress(input.address);
  const inviteCode = input.inviteCode === null ? null : yield* validateInviteCode(input.inviteCode);
  const signingKey = yield* EnvironmentSigningKey;
  const thumbprint = hostKeyThumbprint(signingKey.publicKey);
  if (thumbprint === null) return yield* Effect.die("environment signing key is not SPKI PEM");
  // Hold the cross-process lock across relay creation and local persistence so out-of-order
  // replies cannot overwrite a newer request or recreate one after disconnect.
  return yield* withHostRequestLock(
    Effect.gen(function* () {
      const maskedAddress = maskHostRequestAddress(address);
      const addressDigest = hostRequestAddressDigest(address);
      const existing = yield* readLocalHostRequest;
      const linkStatus = yield* readLocalCloudLinkStatus();

      // If an approved request is still recovering after a partial install or failed connector
      // startup, reuse it only for the same normalized recipient instead of discarding recovery.
      if (
        existing !== null &&
        existing.status === "approved" &&
        existing.relayUrl === input.relayUrl &&
        existing.addressDigest === addressDigest &&
        inviteCode === null
      ) {
        const fresh = yield* pollHostRequest(existing).pipe(
          Effect.catchTags({
            HostEnrollmentRefusedError: (error) => {
              if (error.code === "host_request_rate_limited") {
                return Effect.fail(error);
              }
              return DateTime.now.pipe(
                Effect.flatMap((now) =>
                  writeLocalHostRequestUnlocked({
                    ...existing,
                    status: error.status ?? "expired",
                    updatedAt: DateTime.formatIso(now),
                    lastError: error.message,
                  }),
                ),
                Effect.as(null),
              );
            },
          }),
        );
        if (fresh !== null) {
          if (fresh.challenge !== null) {
            const reused: LocalHostRequest = {
              ...existing,
              expiresAt: fresh.expiresAt,
              updatedAt: DateTime.formatIso(yield* DateTime.now),
            };
            yield* writeLocalHostRequestUnlocked(reused);
            return reused;
          }
          if (fresh.status === "linked") {
            const completed =
              linkStatus === "completed_managed" ||
              (!existing.managedTunnelsEnabled && linkStatus === "completed_publish_only");
            if (completed) {
              const linkedRecord: LocalHostRequest = {
                ...existing,
                status: "linked",
                expiresAt: fresh.expiresAt,
                updatedAt: DateTime.formatIso(yield* DateTime.now),
                lastError: null,
              };
              yield* writeLocalHostRequestUnlocked(linkedRecord);
              return linkedRecord;
            }
            const expiredRecord: LocalHostRequest = {
              ...existing,
              status: "expired",
              expiresAt: fresh.expiresAt,
              updatedAt: DateTime.formatIso(yield* DateTime.now),
              lastError: APPROVAL_INACTIVE_MESSAGE,
            };
            yield* writeLocalHostRequestUnlocked(expiredRecord);
            if (linkStatus === "incomplete") {
              return yield* new HostEnrollmentInputError({
                message:
                  "This machine has an incomplete T3 Connect link and its previous approval expired. Run `t3 connect unlink` first, then try again.",
              });
            }
          } else if (!isActiveHostRequestStatus(fresh.status)) {
            yield* writeLocalHostRequestUnlocked({
              ...existing,
              status: fresh.status,
              expiresAt: fresh.expiresAt,
              updatedAt: DateTime.formatIso(yield* DateTime.now),
            });
          }
        }
      }
      if (linkStatus === "incomplete") {
        return yield* new HostEnrollmentInputError({
          message:
            "This machine has an incomplete T3 Connect link. Run `t3 connect unlink` first, then try again.",
        });
      }

      const proof = yield* signHostProof(input.relayUrl, {
        action: "create",
        address,
        inviteDigest: inviteCode === null ? null : hostInviteDigest(inviteCode),
        managedTunnelsEnabled: true,
        reported: input.reported,
      });
      const view = yield* postHostProof(`${input.relayUrl}/v1/host-requests`, proof);
      const record: LocalHostRequest = {
        requestId: view.requestId,
        relayUrl: input.relayUrl,
        environmentId: yield* (yield* ServerEnvironment.ServerEnvironmentIdentity).getEnvironmentId,
        hostKeyThumbprint: thumbprint,
        words: hostRequestWords({ requestId: view.requestId, hostKeyThumbprint: thumbprint }),
        maskedAddress,
        addressDigest,
        managedTunnelsEnabled: true,
        status: view.status,
        expiresAt: view.expiresAt,
        updatedAt: DateTime.formatIso(yield* DateTime.now),
        lastError: null,
      };
      yield* writeLocalHostRequestUnlocked(record);
      return record;
    }),
  );
});

export const pollHostRequest = Effect.fn("cloud.host_enrollment.poll")(function* (
  record: LocalHostRequest,
) {
  const proof = yield* signHostProof(record.relayUrl, {
    action: "poll",
    requestId: record.requestId,
  });
  return yield* postHostProof(
    `${record.relayUrl}/v1/host-requests/${encodeURIComponent(record.requestId)}/poll`,
    proof,
  );
});

export const cancelHostRequest = Effect.fn("cloud.host_enrollment.cancel")(function* (
  record: LocalHostRequest,
) {
  const proof = yield* signHostProof(record.relayUrl, {
    action: "cancel",
    requestId: record.requestId,
  });
  return yield* postHostProof(
    `${record.relayUrl}/v1/host-requests/${encodeURIComponent(record.requestId)}/cancel`,
    proof,
  );
});

/** Saves what the relay last said, conditional on the current saved record under a cross-process lock. */
export const updateLocalHostRequest = Effect.fn("cloud.host_enrollment.record_status")(function* (
  record: LocalHostRequest,
  update: Partial<Pick<LocalHostRequest, "status" | "expiresAt" | "lastError">>,
) {
  return yield* withHostRequestLock(
    Effect.gen(function* () {
      const current = yield* readLocalHostRequest;
      // Another command replaced, cleared, or finalized the request meanwhile; leave its record alone.
      if (
        current === null ||
        current.requestId !== record.requestId ||
        !isActiveHostRequestStatus(current.status)
      ) {
        return null;
      }
      const next = { ...current, ...update, updatedAt: DateTime.formatIso(yield* DateTime.now) };
      yield* writeLocalHostRequestUnlocked(next);
      return next;
    }),
  );
});

/** One poll. Links when the relay hands out a challenge. Returns whether to keep polling. */
export const stepHostEnrollment = Effect.fn("cloud.host_enrollment.step")(function* <E, R>(
  link: (input: {
    readonly record: LocalHostRequest;
    readonly challenge: string;
  }) => Effect.Effect<void, E, R>,
) {
  const record = yield* readLocalHostRequest;
  if (record === null || !isActiveHostRequestStatus(record.status)) return false;
  // If another flow already linked this machine while a request was still pending, cancel the
  // stale request so a mistyped or forgotten address can never approve it later.
  if (record.status === "pending" && (yield* hasCompletedLocalCloudLink(false))) {
    yield* cancelHostRequest(record).pipe(Effect.ignore);
    yield* updateLocalHostRequest(record, { status: "cancelled", lastError: null });
    return false;
  }
  let keepPollingAfterRefusal = false;
  const view = yield* pollHostRequest(record).pipe(
    Effect.catchTags({
      HostEnrollmentRefusedError: (error) => {
        if (error.code === "host_request_rate_limited") {
          keepPollingAfterRefusal = true;
          return Effect.succeed(null);
        }
        // The relay forgot the request (pruned) or a key changed: nothing more can happen.
        return updateLocalHostRequest(record, {
          status: error.status ?? "expired",
          lastError: error.message,
        }).pipe(Effect.as(null));
      },
    }),
  );
  if (view === null) return keepPollingAfterRefusal;
  if (view.challenge === null) {
    const mapped = localUpdateForRelayView(
      view,
      yield* hasCompletedLocalCloudLink(record.managedTunnelsEnabled),
    );
    yield* updateLocalHostRequest(record, mapped);
    return isActiveHostRequestStatus(mapped.status);
  }
  const inFlight = localUpdateForRelayView(view, false);
  if (inFlight.status !== record.status || view.expiresAt !== record.expiresAt) {
    yield* updateLocalHostRequest(record, inFlight);
  }
  const linked = yield* Effect.exit(link({ record, challenge: view.challenge }));
  if (linked._tag === "Success") {
    yield* updateLocalHostRequest(record, { status: "linked", lastError: null });
    return false;
  }
  const error = Cause.squash(linked.cause);
  const accountMismatch =
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "CloudLinkAccountMismatchError";
  yield* updateLocalHostRequest(record, {
    status: inFlight.status,
    lastError: error instanceof Error ? error.message : "Linking failed.",
  });
  yield* Effect.logWarning("T3 Connect host enrollment could not link yet", {
    requestId: record.requestId,
    cause: linked.cause,
  });
  return !accountMismatch;
});

const FAST_POLL = Duration.seconds(10);
const SLOW_POLL = Duration.minutes(1);
const FAST_POLL_WINDOW = Duration.minutes(30);

/**
 * Polls while a request is open. Fast at first, then once a minute, so an approval given
 * hours later still lands within a minute. Never ends on its own: the CLI can file a new
 * request while this server runs.
 */
export const runHostEnrollment = Effect.fn("cloud.host_enrollment.run")(function* <E, R>(
  link: (input: {
    readonly record: LocalHostRequest;
    readonly challenge: string;
  }) => Effect.Effect<void, E, R>,
) {
  let activeSince: number | null = null;
  while (true) {
    const keepGoing = yield* stepHostEnrollment(link).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logWarning("T3 Connect host enrollment poll failed", { cause }).pipe(
              Effect.as(true),
            ),
      ),
    );
    const now = yield* Clock.currentTimeMillis;
    activeSince = keepGoing ? (activeSince ?? now) : null;
    const fast = activeSince !== null && now - activeSince < Duration.toMillis(FAST_POLL_WINDOW);
    yield* Effect.sleep(fast ? FAST_POLL : SLOW_POLL);
  }
});
