import {
  PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  WS_METHODS,
  type AttachmentCreateUploadUrlInput,
  type AttachmentCreateUploadUrlResult,
  type AttachmentDeleteInput,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { mSource, msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";
import type { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { ConnectionTransientError } from "../connection/model.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { IndirectUploadRoute } from "../connection/routes.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { translatableDetail } from "../errors/translatable.ts";
import { createCheckHttpOriginCommand } from "./connections.ts";
import {
  currentSession,
  environmentRpcUnavailable,
  isLostTransportCause,
  requestInSession,
  type EnvironmentRpcInput,
} from "../rpc/client.ts";
import {
  createEnvironmentCommand,
  createEnvironmentRpcCommand,
  awaitAtomResult,
  runAtomCommand,
  withEnvironmentRpcPermissions,
  type AtomCommand,
} from "./runtime.ts";

type FileTransferMethod =
  | typeof WS_METHODS.assetsReadWorkspaceChunk
  | typeof WS_METHODS.attachmentsBeginUpload
  | typeof WS_METHODS.attachmentsWriteChunk
  | typeof WS_METHODS.attachmentsReadChunk
  | typeof WS_METHODS.attachmentsDelete;

export function createAttachmentEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    openNoiseTransfer: createEnvironmentCommand(runtime, {
      label: "environment-command:attachments:open-noise-transfer",
      execute: Effect.fn("Attachments.openNoiseTransfer")(function* (
        _: undefined,
        registry: AtomRegistry.AtomRegistry,
      ) {
        const supervisor = yield* EnvironmentSupervisor;
        const session = yield* currentSession();
        if (session.transport !== "noise")
          return yield* environmentRpcUnavailable(supervisor.target);
        const permissions = withEnvironmentRpcPermissions(runtime, registry);
        // A reconnect must never send a remaining chunk (or cleanup) to a different socket.
        const bind =
          <T extends FileTransferMethod>(tag: T) =>
          (input: EnvironmentRpcInput<T>) =>
            Effect.gen(function* () {
              if ((yield* currentSession()) !== session)
                return yield* environmentRpcUnavailable(supervisor.target);
              return yield* requestInSession(session, tag, input);
            }).pipe(Effect.provideService(EnvironmentSupervisor, supervisor), permissions);
        return {
          beginUpload: bind(WS_METHODS.attachmentsBeginUpload),
          writeChunk: bind(WS_METHODS.attachmentsWriteChunk),
          readChunk: bind(WS_METHODS.attachmentsReadChunk),
          readWorkspaceChunk: bind(WS_METHODS.assetsReadWorkspaceChunk),
          remove: bind(WS_METHODS.attachmentsDelete),
        };
      }),
    }),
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

export type NoiseAttachmentTransfer = Effect.Success<
  ReturnType<ReturnType<typeof createAttachmentEnvironmentAtoms>["openNoiseTransfer"]["run"]>
>;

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
  if (kilobytes < 1024) return resolve(msg`${{ size: kilobytes }} KB`);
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
