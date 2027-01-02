import type {
  AttachmentCreateUploadUrlInput,
  AttachmentCreateUploadUrlResult,
  AttachmentDeleteInput,
} from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { GENERIC_MIME_TYPES, imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { mSource, msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { ConnectionTransientError } from "../connection/model.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { IndirectUploadRoute } from "../connection/routes.ts";
import { translatableDetail } from "../errors/translatable.ts";
import { isLostTransportCause } from "../rpc/client.ts";
import { createCheckHttpOriginCommand } from "./connections.ts";
import {
  createEnvironmentRpcCommand,
  awaitAtomResult,
  runAtomCommand,
  type AtomCommand,
} from "./runtime.ts";

export function createAttachmentEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    createUploadUrl: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:attachments:create-upload-url",
      tag: WS_METHODS.attachmentsCreateUploadUrl,
    }),
    remove: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:attachments:delete",
      tag: WS_METHODS.attachmentsDelete,
    }),
    checkHttpOrigin: createCheckHttpOriginCommand(runtime),
  };
}

/**
 * Pending uploads expire, so this is the signal to upload the bytes again rather than retry the
 * lookup. A structural `_tag` check rather than a schema check: the squashed cause of a failed
 * RPC is not guaranteed to be a decoded error class instance, only a tagged value.
 */
export function isAssetAttachmentNotFoundFailure(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "AssetAttachmentNotFoundError"
  );
}

/** Typed as transient, so a send that needs the upload keeps its message and tries again. */
const notConnected = () =>
  new ConnectionTransientError({
    reason: "transport",
    ...translatableDetail(msg("The environment is not connected.")),
  });

const requestError = (cause: Cause.Cause<unknown>): unknown =>
  isLostTransportCause(cause) ? notConnected() : Cause.squash(cause);

export type PersistedAttachmentVerification =
  | { readonly status: "verified" }
  | { readonly status: "missing" }
  | { readonly status: "failed"; readonly error: unknown };

export function verifyPersistedAttachmentUpload<A, E>(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly createAssetUrl: (query: {
    readonly environmentId: EnvironmentId;
    readonly input: {
      readonly resource: { readonly _tag: "attachment"; readonly attachmentId: string };
    };
  }) => Atom.Atom<AsyncResult.AsyncResult<A, E>>;
  readonly environmentId: EnvironmentId;
  readonly attachmentId: string;
}): Effect.Effect<PersistedAttachmentVerification> {
  return awaitAtomResult(
    input.registry,
    input.createAssetUrl({
      environmentId: input.environmentId,
      input: { resource: { _tag: "attachment", attachmentId: input.attachmentId } },
    }),
    // `refresh` forces a server round trip: the asset URL query atom caches
    // results (SWR), so a retry right after a transient failure would
    // otherwise re-observe the cached failure and never ask the server.
    { refresh: true },
  ).pipe(
    Effect.matchCause({
      onSuccess: (): PersistedAttachmentVerification => ({ status: "verified" }),
      onFailure: (cause): PersistedAttachmentVerification => {
        const error = requestError(cause);
        return isAssetAttachmentNotFoundFailure(error)
          ? { status: "missing" }
          : { status: "failed", error };
      },
    }),
    Effect.withSpan("Attachments.verifyPersistedUpload"),
  );
}

type AttachmentCreateUploadUrlCommand<E> = AtomCommand<
  { readonly environmentId: EnvironmentId; readonly input: AttachmentCreateUploadUrlInput },
  AttachmentCreateUploadUrlResult,
  E
>;

type AttachmentRemoveCommand<E> = AtomCommand<
  { readonly environmentId: EnvironmentId; readonly input: AttachmentDeleteInput },
  unknown,
  E
>;

export function deletePendingAttachmentUpload<E>(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly remove: AttachmentRemoveCommand<E>;
  readonly environmentId: EnvironmentId;
  readonly attachmentId: string;
}): void {
  void runAtomCommand(
    input.registry,
    input.remove,
    { environmentId: input.environmentId, input: { attachmentId: input.attachmentId } },
    { reportFailure: false, reportDefect: false },
  );
}

export type AttachmentUploadCycleResult =
  | { readonly status: "uploaded"; readonly attachmentId: string }
  | {
      readonly status: "failed";
      readonly step: "mint" | "resolve-url" | "transfer";
      readonly attachmentId: string | null;
      readonly error: unknown;
    };

/**
 * Mints an upload slot and sends the bytes. A failure keeps the minted id in the result so the
 * caller decides between retry and release. Interrupting the cycle aborts the transfer and
 * deletes the fresh mint, including when the interruption arrives while minting.
 */
export function runAttachmentUploadCycle<E, RE, TE>(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly createUploadUrl: AttachmentCreateUploadUrlCommand<E>;
  readonly remove: AttachmentRemoveCommand<RE>;
  readonly environmentId: EnvironmentId;
  readonly upload: AttachmentCreateUploadUrlInput;
  readonly resolveUploadUrl: (relativeUrl: string) => string | null;
  /** Sends the bytes; interrupting it aborts the transfer. */
  readonly transport: (url: string) => Effect.Effect<void, TE>;
}): Effect.Effect<AttachmentUploadCycleResult> {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const minted = yield* Effect.exit(
        input.createUploadUrl.run(input.registry, {
          environmentId: input.environmentId,
          input: input.upload,
        }),
      );
      if (Exit.isFailure(minted)) {
        return {
          status: "failed",
          step: "mint",
          attachmentId: null,
          error: requestError(minted.cause),
        } as const;
      }
      const attachmentId = minted.value.attachmentId;
      return yield* restore(
        Effect.suspend(() => {
          const url = input.resolveUploadUrl(minted.value.relativeUrl);
          if (!url) {
            return Effect.succeed<AttachmentUploadCycleResult>({
              status: "failed",
              step: "resolve-url",
              attachmentId,
              error: notConnected(),
            });
          }
          return input.transport(url).pipe(
            Effect.as<AttachmentUploadCycleResult>({ status: "uploaded", attachmentId }),
            Effect.catch((error) =>
              Effect.succeed<AttachmentUploadCycleResult>({
                status: "failed",
                step: "transfer",
                attachmentId,
                error,
              }),
            ),
          );
        }),
      ).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() =>
            deletePendingAttachmentUpload({
              registry: input.registry,
              remove: input.remove,
              environmentId: input.environmentId,
              attachmentId,
            }),
          ),
        ),
      );
    }),
  ).pipe(Effect.withSpan("Attachments.runUploadCycle"));
}

/**
 * The contract caps what a turn may reference, so a larger advertised value must not admit
 * files the send would then refuse.
 */
export function clampFileAttachmentUploadBytes(advertisedMaxUploadBytes: number): number {
  return Math.min(advertisedMaxUploadBytes, PROVIDER_SEND_TURN_MAX_FILE_BYTES);
}

/**
 * The largest file a server takes: null when it takes none, the contract's cap until its config is
 * known. Mobile configs already follow the route. A null `routeLimit` means the route is not known
 * yet, so the file is kept: sending checks again.
 */
export function serverFileAttachmentLimit(
  config:
    | {
        readonly environment: {
          readonly capabilities: { readonly fileAttachments?: { readonly maxUploadBytes: number } };
        };
      }
    | null
    | undefined,
  routeLimit?: number | null,
): number | null {
  const files = config?.environment.capabilities.fileAttachments;
  if (config && files === undefined) return null;
  if (routeLimit === null) return PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES;
  return Math.min(
    routeLimit ?? Infinity,
    files?.maxUploadBytes ?? PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  );
}

/**
 * A server offers more than the usual cap to a client on a direct route. A client takes the
 * offer only when it can stream the file and its own route is direct.
 */
export function directFileAttachmentUploadBytes(
  advertisedMaxUploadBytes: number,
  directRoute: boolean,
): number {
  return directRoute
    ? Math.min(advertisedMaxUploadBytes, PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES)
    : clampFileAttachmentUploadBytes(advertisedMaxUploadBytes);
}

/**
 * The limit for files that just arrived. Android drops the socket while another app covers this one,
 * so a large file waits for the route. Without one in time it is kept: sending checks again.
 */
export async function awaitFileUploadLimit(
  registry: AtomRegistry.AtomRegistry,
  limitAtom: Atom.Atom<number | null>,
  files: ReadonlyArray<{ readonly sizeBytes: number }>,
  signal?: AbortSignal,
): Promise<number> {
  if (files.every(({ sizeBytes }) => sizeBytes <= PROVIDER_SEND_TURN_MAX_FILE_BYTES)) {
    return registry.get(limitAtom) ?? PROVIDER_SEND_TURN_MAX_FILE_BYTES;
  }
  const limit = await Effect.runPromise(
    AtomRegistry.toStream(registry, limitAtom).pipe(
      Stream.filter((limit) => limit !== null),
      Stream.runHead,
      Effect.timeoutOption("10 seconds"),
    ),
    { signal },
  );
  return Option.getOrElse(Option.flatten(limit), () => PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES);
}

/** Why `files` must not be sent now: too large for the route, or no route yet to judge them by. */
export function fileUploadRefusal(
  limit: number | null,
  files: ReadonlyArray<{ readonly name: string; readonly sizeBytes: number }>,
  resolve: M,
): Error | null {
  const large = files.find((file) => file.sizeBytes > (limit ?? PROVIDER_SEND_TURN_MAX_FILE_BYTES));
  if (large === undefined) return null;
  if (limit === null) return notConnected();
  return new Error(fileAttachmentTooLargeMessage(large.name, limit, resolve));
}

const kilobyteFormats = new Map<string | undefined, Intl.NumberFormat>();
const megabyteFormats = new Map<string | undefined, Intl.NumberFormat>();

/** `locale` is the app's formatting locale; `undefined` follows the host's, like `Intl`. */
export function formatAttachmentSize(
  sizeBytes: number,
  resolve: M = mSource,
  locale: string | undefined,
): string {
  if (sizeBytes === 0) return resolve(msg("0 bytes"));
  const kilobytes = Math.max(1, Math.ceil(sizeBytes / 1024));
  // Pick the unit after rounding, so 1023.5 KB reads "1.0 MB", not "1024 KB".
  if (kilobytes < 1024) {
    let format = kilobyteFormats.get(locale);
    if (!format) {
      format = new Intl.NumberFormat(locale, { useGrouping: false });
      kilobyteFormats.set(locale, format);
    }
    return resolve(msg`${{ size: format.format(kilobytes) }} KB`);
  }
  let format = megabyteFormats.get(locale);
  if (!format) {
    format = new Intl.NumberFormat(locale, {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
      useGrouping: false,
    });
    megabyteFormats.set(locale, format);
  }
  return resolve(msg`${{ size: format.format(sizeBytes / (1024 * 1024)) }} MB`);
}

export function fileAttachmentTooLargeMessage(
  name: string,
  maxUploadBytes: number,
  resolve: M = mSource,
): string {
  const size =
    maxUploadBytes >= 1024 * 1024 && maxUploadBytes % (1024 * 1024) === 0
      ? resolve(msg`${{ count: maxUploadBytes / (1024 * 1024) }} MB`)
      : maxUploadBytes >= 1024 && maxUploadBytes % 1024 === 0
        ? resolve(msg`${{ count: maxUploadBytes / 1024 }} KB`)
        : resolve(
            msg`${plural(
              { count: maxUploadBytes },
              {
                one: part`${{ count: maxUploadBytes }} byte`,
                other: part`${{ count: maxUploadBytes }} bytes`,
              },
            )}`,
          );
  return resolve(msg`'${{ name }}' exceeds the ${{ size }} attachment limit.`);
}

/** Says how to attach the file when only the route, not the server or the app, refuses its size. */
export function uploadTooLargeMessage(
  file: { readonly name: string; readonly sizeBytes: number },
  maxUploadBytes: number,
  indirectRoute: IndirectUploadRoute | null,
  resolve: M = mSource,
): string {
  if (
    indirectRoute === null ||
    maxUploadBytes !== PROVIDER_SEND_TURN_MAX_FILE_BYTES ||
    file.sizeBytes > PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES
  ) {
    return fileAttachmentTooLargeMessage(file.name, maxUploadBytes, resolve);
  }
  const { name } = file;
  const limit = maxUploadBytes / (1024 * 1024);
  const directLimit = PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES / (1024 * 1024 * 1024);
  return indirectRoute === "t3-connect"
    ? resolve(
        msg`'${{ name }}' exceeds the ${{ limit }} MB attachment limit over T3 Connect. Connect over LAN or Tailscale to attach files up to ${{ directLimit }} GB.`,
      )
    : resolve(
        msg`'${{ name }}' exceeds the ${{ limit }} MB attachment limit on this connection. Connect over LAN or Tailscale to attach files up to ${{ directLimit }} GB.`,
      );
}

/**
 * The type a previewed file is added to a draft with: what its source reported, except that an
 * image reported as nothing or as a generic type takes the type its first bytes show.
 */
export function previewFileMimeType(input: {
  readonly kind: "image" | "video";
  readonly reportedType: string;
  readonly head: Uint8Array;
}): string {
  const reported = input.reportedType.split(";", 1)[0]?.trim() ?? "";
  const sniffed =
    input.kind === "image" && (reported === "" || GENERIC_MIME_TYPES.has(reported))
      ? imageMimeTypeFromBytes(input.head)
      : null;
  return sniffed ?? reported;
}

interface AttachmentSource {
  /** The client's own handle on the bytes, compared by identity. */
  readonly file?: object | null | undefined;
  readonly uploadedAttachmentId?: string | undefined;
  readonly uploadEnvironmentId?: EnvironmentId | undefined;
}

/** Name, type and size can match an edited copy; only these prove two attachments are one file. */
export function isSameAttachmentFile(a: AttachmentSource, b: AttachmentSource): boolean {
  return (
    (a.file != null && a.file === b.file) ||
    (a.uploadedAttachmentId !== undefined &&
      a.uploadedAttachmentId === b.uploadedAttachmentId &&
      a.uploadEnvironmentId === b.uploadEnvironmentId)
  );
}

/**
 * One act of adding attachments (a paste, a pick, a recording), open from that act until its
 * attachments are in the draft. `later` collects what joined a draft in the meantime.
 */
export interface AttachmentAddition {
  readonly began: number;
  readonly later: Set<string>;
}

// Holds only additions still preparing, so it is empty whenever nothing is.
const openAdditions: AttachmentAddition[] = [];
let additionsBegun = 0;

/** Call when the user adds something, before the first await; pair with {@linkcode endAttachmentAddition}. */
export function beginAttachmentAddition(): AttachmentAddition {
  additionsBegun += 1;
  const addition = { began: additionsBegun, later: new Set<string>() };
  openAdditions.push(addition);
  return addition;
}

export function endAttachmentAddition(addition: AttachmentAddition): void {
  const index = openAdditions.indexOf(addition);
  if (index !== -1) openAdditions.splice(index, 1);
}

/** Where `addition`'s attachments belong in `held`: ahead of the first one added after it began. */
export function addedOrderIndex(
  held: ReadonlyArray<{ readonly id: string }>,
  addition: AttachmentAddition | undefined,
): number {
  if (addition === undefined || addition.later.size === 0) return held.length;
  const index = held.findIndex((attachment) => addition.later.has(attachment.id));
  return index === -1 ? held.length : index;
}

/**
 * `held` with `added` in the order the user added them, however long each took to prepare.
 * Without an `addition` they are appended and noted nowhere: that is how attachments the user
 * added earlier come back (a move between drafts, a restore after a failed send), and those are
 * not later than what is still preparing.
 */
export function insertInAddedOrder<T extends { readonly id: string }>(
  held: ReadonlyArray<T>,
  added: ReadonlyArray<T>,
  addition?: AttachmentAddition,
): T[] {
  if (addition === undefined) return [...held, ...added];
  // Every addition still preparing that began before this one sees these as later than itself.
  for (const open of openAdditions) {
    if (open.began >= addition.began) break;
    for (const attachment of added) open.later.add(attachment.id);
  }
  const at = addedOrderIndex(held, addition);
  return [...held.slice(0, at), ...added, ...held.slice(at)];
}
