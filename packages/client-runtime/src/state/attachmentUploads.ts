import { msg } from "gt-i18n";
import { ConnectionTransientError } from "../connection/model.ts";
import {
  MarkedText,
  messageFromError,
  translatableDetail,
  translatableMessage,
} from "../errors/translatable.ts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Hash from "effect/Hash";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { shouldRetryThreadOutboxDelivery } from "./threadOutbox.ts";

export class AttachmentUploadError extends Schema.TaggedError<AttachmentUploadError>()(
  "AttachmentUploadError",
  { message: Schema.String, i18nMessage: Schema.optionalKey(MarkedText), cause: Schema.Defect() },
) {}

const isAttachmentUploadError = Schema.is(AttachmentUploadError);

export function attachmentUploadError(cause: unknown): AttachmentUploadError {
  if (isAttachmentUploadError(cause)) return cause;
  return new AttachmentUploadError({
    ...(cause instanceof Error
      ? messageFromError(cause)
      : translatableMessage(msg("Upload failed. Tap to retry."))),
    cause,
  });
}

const UPLOAD_STALL_CHECK_MS = 10_000;
/** Five minutes without progress, as on web: a slow link can take minutes to answer after the last byte is handed over. */
const UPLOAD_STALL_LIMIT_CHECKS = 30;

/**
 * Runs a native transfer, which can hang without rejecting. `onStall` runs at every check without
 * progress, and the last one aborts the transfer and fails with a retryable error. Checks are
 * counted instead of time, because a suspended app runs none while its transfer may go on.
 */
export function limitUploadStall<A>(input: {
  readonly signal: AbortSignal;
  readonly onStall: () => void;
  readonly transfer: (signal: AbortSignal, reportProgress: (sent: number) => void) => Promise<A>;
}): Promise<A> {
  return new Promise<A>((resolve, reject) => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stalledChecks = 0;
    const stop = () => {
      clearTimeout(timer);
      input.signal.removeEventListener("abort", abort);
    };
    const abort = () => {
      stop();
      controller.abort();
    };
    const arm = () => {
      clearTimeout(timer);
      // oxlint-disable-next-line effecttsgo/global-timers -- Wraps the clients' native upload promises, outside an Effect runtime.
      timer = setTimeout(() => {
        stalledChecks += 1;
        input.onStall();
        if (stalledChecks < UPLOAD_STALL_LIMIT_CHECKS) {
          arm();
          return;
        }
        // Rejects first: a native abort may never settle, or settle with a cancellation.
        reject(
          new ConnectionTransientError({
            reason: "timeout",
            ...translatableDetail(msg("Upload timed out")),
          }),
        );
        abort();
      }, UPLOAD_STALL_CHECK_MS);
    };
    input.signal.addEventListener("abort", abort);
    arm();
    if (input.signal.aborted) abort();
    let furthest = 0;
    const reportProgress = (sent: number) => {
      // iOS silently restarts a dead transfer about every minute, reporting its first bytes again.
      if (controller.signal.aborted || sent <= furthest) return;
      furthest = sent;
      stalledChecks = 0;
      arm();
    };
    // Async, so a native call that throws at once also clears the timer.
    const run = async () => input.transfer(controller.signal, reportProgress);
    void run().then(resolve, reject).finally(stop);
  });
}

export type AttachmentUploadStatus =
  /** `retrying` marks an upload started again after it failed. */
  | { readonly status: "uploading"; readonly progress: number; readonly retrying?: true }
  | { readonly status: "ready" }
  | { readonly status: "failed"; readonly reason: string; readonly i18nMessage?: MarkedText };

const uploading = (progress: number, retry: boolean): AttachmentUploadStatus =>
  retry ? { status: "uploading", progress, retrying: true } : { status: "uploading", progress };

/** Equal by id; the request and retry flag only matter when starting a transfer. */
class UploadKey<Request> implements Equal.Equal {
  readonly id: string;
  readonly request: Request | null;
  readonly retry: boolean;
  constructor(id: string, request: Request | null, retry = false) {
    this.id = id;
    this.request = request;
    this.retry = retry;
  }
  [Equal.symbol](that: unknown): boolean {
    return that instanceof UploadKey && that.id === this.id;
  }
  [Hash.symbol](): number {
    return Hash.string(this.id);
  }
}

interface Owner {
  /** Its transfer has begun and has not failed. */
  started: boolean;
  /** The environment lost its connection during the transfer. */
  lostConnection: boolean;
  /** Where the transfer sends to. */
  address: string | undefined;
}

/** How many attachments the clients upload to one environment at once. */
export const ATTACHMENT_UPLOADS_PER_ENVIRONMENT = 3;

/**
 * Every upload of an attachment, shared by key. Holders keep an upload running, and anyone who
 * needs its result joins the running upload instead of starting another. An upload is
 * interrupted once nothing holds it.
 */
export function createAttachmentUploadRegistry<Request>(options: {
  readonly key: (request: Request) => string;
  readonly environmentId: (request: Request) => EnvironmentId;
  /** Uploads running at once against one environment; the rest wait their turn. */
  readonly concurrencyPerEnvironment: number;
  /** Where the environment is connected; a reconnect can change it. */
  readonly address?: (request: Request) => string | undefined;
  /** Uploads one attachment and returns its uploaded id; interrupting it cancels the transfer. */
  readonly upload: (
    request: Request,
    reportProgress: (progress: number) => void,
  ) => Effect.Effect<string, AttachmentUploadError>;
  /** Saves a finished upload's id; the upload is ready once this succeeds. */
  readonly onUploaded?: (
    request: Request,
    uploadedId: string,
  ) => Effect.Effect<void, AttachmentUploadError>;
  readonly onChange?: (statuses: Readonly<Record<string, AttachmentUploadStatus>>) => void;
}) {
  let statuses: Readonly<Record<string, AttachmentUploadStatus>> = {};
  function setStatus(key: string, status: AttachmentUploadStatus | undefined) {
    const previous = statuses[key];
    if (
      previous === status ||
      (previous?.status === "uploading" &&
        status?.status === "uploading" &&
        previous.progress === status.progress &&
        previous.retrying === status.retrying)
    )
      return;
    const next = { ...statuses };
    if (status) next[key] = status;
    else delete next[key];
    statuses = next;
    options.onChange?.(statuses);
  }

  const permits = new Map<EnvironmentId, Semaphore.Semaphore>();
  const permitsFor = (environmentId: EnvironmentId) => {
    let semaphore = permits.get(environmentId);
    if (semaphore === undefined) {
      semaphore = Semaphore.makeUnsafe(options.concurrencyPerEnvironment);
      permits.set(environmentId, semaphore);
    }
    return semaphore;
  };
  const running = new Map<string, Fiber.Fiber<string, AttachmentUploadError>>();
  // The entry that owns each key's status: an invalidated entry finishing or closing late must
  // not overwrite or clear the status of the entry that replaced it.
  const owners = new Map<string, Owner>();
  const setOwnStatus = (owner: Owner, key: string, status: AttachmentUploadStatus | undefined) => {
    if (owners.get(key) === owner) setStatus(key, status);
  };

  const transfer = (key: UploadKey<Request>, owner: Owner) => {
    const request = key.request!;
    return Effect.suspend(() => {
      owner.started = true;
      owner.address = options.address?.(request);
      if (statuses[key.id]?.status !== "uploading") {
        setOwnStatus(owner, key.id, uploading(0, key.retry));
      }
      return options.upload(request, (progress) =>
        setOwnStatus(
          owner,
          key.id,
          uploading(Math.floor(Math.max(0, Math.min(1, progress)) * 20) / 20, key.retry),
        ),
      );
    }).pipe(
      Semaphore.withPermits(permitsFor(options.environmentId(request)), 1),
      Effect.tap((uploadedId) => options.onUploaded?.(request, uploadedId) ?? Effect.void),
      Effect.tap(() => Effect.sync(() => setOwnStatus(owner, key.id, { status: "ready" }))),
      Effect.tapError((error) =>
        Effect.sync(() => {
          owner.started = false;
          if (
            owner.lostConnection &&
            owners.get(key.id) === owner &&
            shouldRetryThreadOutboxDelivery(error)
          ) {
            // It broke with its connection, so it starts over, now or on the next one.
            restart(key.id);
            return;
          }
          setOwnStatus(owner, key.id, {
            status: "failed",
            reason: error.message,
            ...(error.i18nMessage ? { i18nMessage: error.i18nMessage } : {}),
          });
        }),
      ),
    );
  };

  const scope = Scope.makeUnsafe();
  const uploads = Effect.runSync(
    Scope.provide(scope)(
      RcMap.make({
        lookup: Effect.fn("AttachmentUploads.lookup")(function* (key: UploadKey<Request>) {
          const owner: Owner = { started: false, lostConnection: false, address: undefined };
          owners.set(key.id, owner);
          setStatus(key.id, uploading(0, key.retry));
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              setOwnStatus(owner, key.id, undefined);
              if (owners.get(key.id) === owner) owners.delete(key.id);
            }),
          );
          // Starts in the holder's call, so an upload begins as soon as something holds it.
          const fiber = yield* Effect.forkScoped(transfer(key, owner), {
            startImmediately: true,
          });
          running.set(key.id, fiber);
          fiber.addObserver(() => {
            if (running.get(key.id) === fiber) running.delete(key.id);
          });
          return fiber;
        }),
      }),
    ),
  );
  let disposed = false;
  function holdUpload(key: UploadKey<Request>): () => void {
    if (disposed) return () => {};
    const holder = Scope.makeUnsafe();
    Effect.runSync(Scope.provide(holder)(RcMap.get(uploads, key)));
    let released = false;
    return () => {
      if (released) return;
      released = true;
      Effect.runFork(Scope.close(holder, Exit.void));
    };
  }

  const synced = new Map<string, () => void>();
  let requested: ReadonlyArray<Request> = [];
  let lost: ReadonlySet<EnvironmentId> = new Set();
  function letGo(id: string) {
    synced.get(id)?.();
    synced.delete(id);
  }
  /** The connection came back at another address, and the transfer still sends to the old one. */
  const isStranded = (owner: Owner | undefined, request: Request) => {
    if (!owner?.lostConnection || owner.address === undefined) return false;
    const address = options.address?.(request);
    return address !== undefined && address !== owner.address;
  };
  function syncUploads(requests: ReadonlyArray<Request>, retryKey?: string) {
    if (disposed) return;
    requested = requests;
    const keys = new Map(requests.map((request) => [options.key(request), request]));
    for (const id of synced.keys()) if (!keys.has(id)) letGo(id);
    for (const [id, request] of keys) {
      const owner = owners.get(id);
      if (lost.has(options.environmentId(request))) {
        if (!owner?.started) {
          letGo(id);
          continue;
        }
        owner.lostConnection = true;
      } else if (statuses[id]?.status === "uploading" && isStranded(owner, request)) {
        // Starts over below, unless a send still waits for this transfer.
        letGo(id);
      }
      if (!synced.has(id)) synced.set(id, holdUpload(new UploadKey(id, request, id === retryKey)));
    }
  }

  /** Drops a failed upload so the next holder starts it again. */
  function invalidate(key: string) {
    Effect.runSync(RcMap.invalidate(uploads, new UploadKey<Request>(key, null)));
  }

  /** Drops the key's upload and replaces it if `sync` holds it. */
  function restart(key: string) {
    const retry = statuses[key]?.status === "failed";
    invalidate(key);
    letGo(key);
    syncUploads(requested, retry ? key : undefined);
  }

  return {
    /** Keeps the request's upload running until the returned release is called. */
    hold(request: Request): () => void {
      return holdUpload(new UploadKey(options.key(request), request));
    },
    /**
     * Holds exactly these uploads; anything no longer requested and held nowhere else stops. In a
     * disconnected environment a transfer that has begun goes on, because its bytes travel on
     * their own request. The others start on the next connection.
     */
    sync(requests: ReadonlyArray<Request>, disconnected: ReadonlySet<EnvironmentId> = new Set()) {
      lost = disconnected;
      syncUploads(requests);
    },
    invalidate,
    restart,
    /**
     * Uploads the request, joining its running or finished upload. A failed one starts again,
     * so a retrying send never just rejoins the failure.
     */
    upload(request: Request): Effect.Effect<string, AttachmentUploadError> {
      return Effect.suspend(() => {
        if (disposed) return Effect.fail(attachmentUploadError(new Error("Upload cancelled.")));
        const key = options.key(request);
        const retry = statuses[key]?.status === "failed";
        if (retry) restart(key);
        return RcMap.get(uploads, new UploadKey(key, request, retry)).pipe(
          Effect.flatMap(Fiber.join),
          Effect.scoped,
        );
      });
    },
    /** Starts a failed upload that `sync` holds again. */
    retry(key: string) {
      if (statuses[key]?.status === "failed") restart(key);
    },
    /** The key's running upload, to await it without holding it. */
    current(key: string): Fiber.Fiber<string, AttachmentUploadError> | undefined {
      return running.get(key);
    },
    status(key: string): AttachmentUploadStatus | undefined {
      return statuses[key];
    },
    async settled() {
      while (running.size > 0) {
        await Effect.runPromise(Fiber.awaitAll([...running.values()]));
      }
    },
    dispose() {
      disposed = true;
      synced.clear();
      Effect.runFork(Scope.close(scope, Exit.void));
      statuses = {};
      options.onChange?.(statuses);
    },
  };
}
