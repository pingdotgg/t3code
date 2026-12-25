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
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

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

let lastAddition = 0;
// Holds only the latest additions: an attachment without an entry counts as older than all of them.
const MAX_RANKED_ATTACHMENTS = 1000;
const additionById = new Map<string, number>();
const additionOf = ({ id }: { readonly id: string }) => additionById.get(id) ?? 0;

/** Call when the user adds attachments, before preparing them. */
export const nextAttachmentAddition = () => ++lastAddition;

/** Remembers when attachments were added, or put back into a draft: the last call counts. */
export function rankAttachments(
  attachments: ReadonlyArray<{ readonly id: string }>,
  addition = nextAttachmentAddition(),
): void {
  for (const { id } of attachments) {
    additionById.delete(id);
    additionById.set(id, addition);
  }
  for (const id of additionById.keys()) {
    if (additionById.size <= MAX_RANKED_ATTACHMENTS) break;
    additionById.delete(id);
  }
}

/**
 * For attachments moving to a draft that holds `held`: they go behind those, but stay ahead of
 * later ones still being prepared that will follow them there.
 */
export function rankAttachmentsBehind(
  held: ReadonlyArray<{ readonly id: string }>,
  moved: ReadonlyArray<{ readonly id: string }>,
): void {
  let latest = Math.max(0, ...held.map(additionOf));
  for (const attachment of moved) {
    latest = Math.max(latest, additionOf(attachment));
    rankAttachments([attachment], latest);
  }
}

/**
 * Puts prepared attachments ahead of any the user added later that were ready sooner.
 * `added` keeps its own order; one that was never ranked goes last.
 */
export function insertInAddedOrder<T extends { readonly id: string }>(
  held: ReadonlyArray<T>,
  added: ReadonlyArray<T>,
): T[] {
  const result = [...held];
  let from = 0;
  for (const item of added) {
    const addition = additionById.get(item.id) ?? Infinity;
    const later = result.findIndex((other, index) => index >= from && additionOf(other) > addition);
    const place = later < 0 ? result.length : later;
    result.splice(place, 0, item);
    from = place + 1;
  }
  return result;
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
