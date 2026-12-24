import * as NodeOS from "node:os";

import {
  RelayHostRequestHostView,
  RelayHostRequestStatus,
  RelayProtectedError,
  type RelayHostRequestReported,
} from "@t3tools/contracts/relay";
import { hostKeyThumbprint, maskHostRequestAddress } from "@t3tools/shared/hostRequest";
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
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CLOUD_HOST_REQUEST_SECRET, CLOUD_LINK_REVOKED, CLOUD_LINKED_USER_ID } from "./config.ts";
import { EnvironmentSigningKey } from "./environmentKeys.ts";
import { acquireServiceSelectionLock } from "./serviceSelectionLock.ts";

/**
 * `t3 connect --for`: the CLI files a request and exits. The background server polls it with
 * proofs signed by the environment key and, once a signed-in device approves, links through the
 * normal link flow exactly once. See docs/internals/06_t3-connect.md.
 */

const RETRY_HINT = "Run `t3 connect --for <email>` to ask again.";

/** `failed` is local only: the approval was spent but this machine did not finish linking. */
export const LocalHostRequestStatus = Schema.Union([
  RelayHostRequestStatus,
  Schema.Literal("failed"),
]);
export type LocalHostRequestStatus = typeof LocalHostRequestStatus.Type;

/** What this machine remembers about its request. No secret: the request ID confers nothing. */
export const LocalHostRequest = Schema.Struct({
  requestId: Schema.String,
  relayUrl: Schema.String,
  hostKeyThumbprint: Schema.String,
  maskedAddress: Schema.String,
  status: LocalHostRequestStatus,
  expiresAt: Schema.String,
  lastError: Schema.NullOr(Schema.String),
});
export type LocalHostRequest = typeof LocalHostRequest.Type;
const decodeLocal = Schema.decodeUnknownEffect(Schema.fromJsonString(LocalHostRequest));
const encodeLocal = Schema.encodeEffect(Schema.fromJsonString(LocalHostRequest));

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

export const isActiveHostRequestStatus = (status: LocalHostRequestStatus): boolean =>
  status === "pending" || status === "approved";

/** A terminal status when the relay confirmed one or confirmed the request is gone, else null. */
const terminalStatusForRefusal = (
  error: HostEnrollmentRefusedError,
): RelayHostRequestStatus | null => {
  if (error.status !== null) return isActiveHostRequestStatus(error.status) ? null : error.status;
  return error.code === "host_request_not_found" || error.reason === "key_mismatch"
    ? "expired"
    : null;
};

/** True when this machine holds a T3 Connect link that was not revoked. */
export const isLinkedLocally = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const [linkedUser, revoked] = yield* Effect.all([
    secrets.get(CLOUD_LINKED_USER_ID),
    secrets.get(CLOUD_LINK_REVOKED),
  ]);
  return Option.isSome(linkedUser) && Option.isNone(revoked);
});

/**
 * Serializes request writes, unlink cleanup, and link activation across the CLI and the server.
 * Not reentrant.
 */
export const withHostRequestLock = Effect.fnUntraced(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  if (secrets.directory === undefined) return yield* effect;
  const lockPath = `${secrets.directory}/${CLOUD_HOST_REQUEST_SECRET}`;
  return yield* Effect.acquireUseRelease(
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
  );
});

export const readLocalHostRequest = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const bytes = yield* secrets.get(CLOUD_HOST_REQUEST_SECRET);
  if (Option.isNone(bytes)) return null;
  // A record this version cannot read counts as absent, so a new request can replace it.
  return yield* decodeLocal(new TextDecoder().decode(bytes.value)).pipe(
    Effect.orElseSucceed(() => null),
  );
});

const writeLocalHostRequest = Effect.fnUntraced(function* (record: LocalHostRequest) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const encoded = yield* encodeLocal(record).pipe(Effect.orDie);
  yield* secrets.set(CLOUD_HOST_REQUEST_SECRET, new TextEncoder().encode(encoded));
});

const readActive = (requestId: string) =>
  readLocalHostRequest.pipe(
    Effect.map((current) =>
      current !== null &&
      current.requestId === requestId &&
      isActiveHostRequestStatus(current.status)
        ? current
        : null,
    ),
  );

/** True while `requestId` is still this machine's open request. */
export const isCurrentHostRequest = (requestId: string) =>
  readActive(requestId).pipe(Effect.map((current) => current !== null));

/** Removes the saved request. The caller holds `withHostRequestLock`. */
export const removeLocalHostRequestUnlocked = Effect.fn(
  "cloud.host_enrollment.remove_local_unlocked",
)(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const previous = yield* readLocalHostRequest;
  yield* secrets.remove(CLOUD_HOST_REQUEST_SECRET);
  return previous;
});

/** Saves an update only while `requestId` is still the open request. Skips no-op writes. */
export const updateHostRequestIfCurrent = Effect.fn("cloud.host_enrollment.update")(function* (
  requestId: string,
  update: Partial<Pick<LocalHostRequest, "status" | "expiresAt" | "lastError">>,
) {
  return yield* withHostRequestLock(
    Effect.gen(function* () {
      const current = yield* readActive(requestId);
      if (current === null) return null;
      const next = { ...current, ...update };
      if (
        next.status !== current.status ||
        next.expiresAt !== current.expiresAt ||
        next.lastError !== current.lastError
      ) {
        yield* writeLocalHostRequest(next);
      }
      return next;
    }),
  );
});

/**
 * Runs `install` only while `requestId` is still the open request, then marks it linked. The lock
 * makes this the one activation: unlink or cancel either finishes first and wins, or waits.
 */
export const activateHostRequest = Effect.fn("cloud.host_enrollment.activate")(function* <A, E, R>(
  requestId: string,
  install: Effect.Effect<A, E, R>,
) {
  return yield* withHostRequestLock(
    Effect.gen(function* () {
      const current = yield* readActive(requestId);
      if (current === null) return false;
      yield* install;
      yield* writeLocalHostRequest({ ...current, status: "linked", lastError: null });
      return true;
    }),
  );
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

const unreachable = (cause: unknown) =>
  new HostEnrollmentUnavailableError({
    message: "Could not reach T3 Connect. Check this machine's network connection.",
    cause,
  });

/** Posts a signed proof and decodes the host view. */
const postHostProof = Effect.fn("cloud.host_enrollment.post")(
  function* (url: string, proof: string) {
    const http = yield* HttpClient.HttpClient;
    const response = yield* HttpClientRequest.post(url).pipe(
      HttpClientRequest.bodyJson({ proof }),
      Effect.flatMap(http.execute),
      withRelayClientTracing,
      Effect.mapError(unreachable),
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
    const decoded = yield* HttpClientResponse.schemaBodyJson(RelayProtectedError)(response).pipe(
      Effect.option,
    );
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
  Effect.catchTags({ TimeoutError: (cause) => Effect.fail(unreachable(cause)) }),
);

const postAction = (record: LocalHostRequest, action: "poll" | "cancel") =>
  signHostProof(record.relayUrl, { action, requestId: record.requestId }).pipe(
    Effect.flatMap((proof) =>
      postHostProof(
        `${record.relayUrl}/v1/host-requests/${encodeURIComponent(record.requestId)}/${action}`,
        proof,
      ),
    ),
  );

export const cancelHostRequest = (record: LocalHostRequest) => postAction(record, "cancel");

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
 * Files a request and saves it, replacing any earlier one. The relay returns the same request
 * for a retry with the same inputs. Withdraws a different earlier request so it cannot be approved.
 */
export const createHostRequest = Effect.fn("cloud.host_enrollment.create")(function* (input: {
  readonly relayUrl: string;
  readonly address: string;
  readonly reported: RelayHostRequestReported;
}) {
  const thumbprint = hostKeyThumbprint((yield* EnvironmentSigningKey).publicKey);
  if (thumbprint === null) return yield* Effect.die("environment signing key is not SPKI PEM");
  // Hold the lock across the relay call so an unlink cannot finish between create and save.
  const { record, previous } = yield* withHostRequestLock(
    Effect.gen(function* () {
      const previous = yield* readLocalHostRequest;
      const proof = yield* signHostProof(input.relayUrl, {
        action: "create",
        address: input.address,
        managedTunnelsEnabled: true,
        reported: input.reported,
      });
      const view = yield* postHostProof(`${input.relayUrl}/v1/host-requests`, proof);
      const record: LocalHostRequest = {
        requestId: view.requestId,
        relayUrl: input.relayUrl,
        hostKeyThumbprint: thumbprint,
        maskedAddress: maskHostRequestAddress(input.address),
        status: view.status,
        expiresAt: view.expiresAt,
        lastError: null,
      };
      yield* writeLocalHostRequest(record);
      return { record, previous };
    }),
  );
  if (
    previous !== null &&
    previous.requestId !== record.requestId &&
    isActiveHostRequestStatus(previous.status)
  ) {
    yield* cancelHostRequest(previous).pipe(Effect.ignore);
  }
  return record;
});

type LinkApprovedHost<E, R> = (
  record: LocalHostRequest,
  approval: { readonly challenge: string; readonly directAccess: boolean | undefined },
) => Effect.Effect<unknown, E, R>;

/**
 * One poll of the open request. Hands an approval challenge to `link` and returns the request ID
 * to keep polling, or null when nothing is left to poll. `link` marks the request linked through
 * `activateHostRequest`.
 */
export const stepHostEnrollment = Effect.fn("cloud.host_enrollment.step")(function* <E, R>(
  link: LinkApprovedHost<E, R>,
) {
  const record = yield* readLocalHostRequest;
  if (record === null || !isActiveHostRequestStatus(record.status)) return null;
  const update = (patch: Parameters<typeof updateHostRequestIfCurrent>[1]) =>
    updateHostRequestIfCurrent(record.requestId, patch);

  const view = yield* postAction(record, "poll").pipe(
    Effect.catchTags({
      HostEnrollmentRefusedError: (error) => {
        // Rate limits and proof refusals such as clock skew keep the request open.
        const terminal = terminalStatusForRefusal(error);
        return update(
          terminal === null
            ? { lastError: error.message }
            : { status: terminal, lastError: `${error.message}. ${RETRY_HINT}` },
        ).pipe(Effect.as(terminal === null ? record.requestId : null));
      },
    }),
  );
  if (view === null || typeof view === "string") return view;

  // The approval is spent. A failed install that still wrote the link counts; the normal startup
  // flow finishes the tunnel. Anything else needs a fresh request.
  if (view.status === "linked") {
    yield* update(
      (yield* isLinkedLocally)
        ? { status: "linked", lastError: null }
        : {
            status: "failed",
            lastError: `${record.lastError ?? "The approval was used, but this machine did not finish linking."} ${RETRY_HINT}`,
          },
    );
    return null;
  }
  // Linked another way meanwhile. Withdraw so a later approval cannot link a second time.
  if (yield* isLinkedLocally) {
    yield* cancelHostRequest(record).pipe(Effect.ignore);
    yield* update({ status: "cancelled", lastError: "This machine is already linked." });
    return null;
  }
  yield* update({ status: view.status, expiresAt: view.expiresAt, lastError: null });
  if (view.challenge === null)
    return isActiveHostRequestStatus(view.status) ? record.requestId : null;
  const linked = yield* Effect.exit(
    link(record, { challenge: view.challenge, directAccess: view.directAccess }),
  );
  if (linked._tag === "Failure") {
    const error = Cause.squash(linked.cause);
    yield* update({ lastError: error instanceof Error ? error.message : "Linking failed." });
    yield* Effect.logWarning("T3 Connect host enrollment could not link yet", {
      requestId: record.requestId,
      cause: linked.cause,
    });
    return record.requestId;
  }
  return null;
});

const FAST_POLL = Duration.seconds(10);
const SLOW_POLL = Duration.minutes(1);
const FAST_POLL_WINDOW = Duration.minutes(30);

/**
 * Polls while a request is open: fast at first, then once a minute, so an approval given hours
 * later still lands within a minute. Never ends: the CLI can file a new request at any time.
 */
export const runHostEnrollment = Effect.fn("cloud.host_enrollment.run")(function* <E, R>(
  link: LinkApprovedHost<E, R>,
) {
  let activeRequestId: string | null = null;
  let activeSince: number | null = null;
  while (true) {
    // `undefined`: the poll failed, so keep polling the same request.
    const requestId = yield* stepHostEnrollment(link).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logWarning("T3 Connect host enrollment poll failed", { cause }).pipe(
              Effect.as(undefined),
            ),
      ),
    );
    const now = yield* Clock.currentTimeMillis;
    if (requestId === null) {
      activeRequestId = null;
      activeSince = null;
    } else if (requestId !== undefined && requestId !== activeRequestId) {
      // A replacement request gets its own fast window.
      activeRequestId = requestId;
      activeSince = now;
    } else {
      activeSince ??= now;
    }
    const fast = activeSince !== null && now - activeSince < Duration.toMillis(FAST_POLL_WINDOW);
    yield* Effect.sleep(fast ? FAST_POLL : SLOW_POLL);
  }
});
