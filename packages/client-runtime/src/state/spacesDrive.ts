import { mSource, msg, type M } from "gt-i18n";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { WS_METHODS } from "@t2code/contracts/rpc";
import {
  SpaceDriveError,
  type SpaceCapability,
  type SpaceDriveImportEvent,
  type SpaceDriveImportReason,
  type SpaceDriveImportStartInput,
  type SpaceDriveLinkInput,
  type SpaceDriveLinkResult,
  type SpaceDriveStatusInput,
  type SpacePageId,
} from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { errorDisplayMessage, translatableMessage, type Marked } from "../errors/translatable.ts";
import { EnvironmentRpcUnavailableError, requestGuarded } from "../rpc/client.ts";
import type { SpacePageLiveSignal } from "../spaces/livePage.ts";
import {
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
  createEnvironmentRpcStreamCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";
import { spacesFeature } from "./spacesLibrary.ts";

const queryOptions = { idleTtlMs: 0, staleTimeMs: 0 } as const;
const keyOf = (environmentId: EnvironmentId, pageId: SpacePageId) =>
  JSON.stringify([environmentId, pageId]);

const unavailable = (environmentId: EnvironmentId, message: Marked) =>
  new EnvironmentRpcUnavailableError({ environmentId, ...translatableMessage(message) });
const unsupported = (environmentId: EnvironmentId) =>
  unavailable(environmentId, msg("This server can't use Google Drive."));

// Same English as `SpaceDriveError.message` in contracts.
const ERROR_MESSAGES: Readonly<Record<SpaceDriveError["reason"], string>> = {
  disabled: msg("Google Drive is turned off."),
  not_configured: msg("Add your Google app before using Google Drive."),
  invalid_app: msg("Google did not accept the app's client ID and secret."),
  attempt_not_found: msg("That sign-in is no longer open. Start again."),
  attempt_expired: msg("The sign-in took too long. Start again."),
  invalid_callback: msg("That address is not the one Google sent you to."),
  authorization_denied: msg("Google sign-in was cancelled."),
  authorization_failed: msg("Google sign-in failed."),
  wrong_account: msg("Sign in with the same Google account you connected before."),
  api_disabled: msg("Turn on the Google Drive API and Google Docs API for your Google app."),
  reconnect_required: msg("Reconnect your Google account."),
  account_not_found: msg("That Google account is not connected."),
  account_limit: msg("Too many Google accounts are connected."),
  link_not_found: msg("This page is not connected to a Google Doc."),
  conflict_not_found: msg("That conflict changed or was already resolved."),
  rate_limited: msg("Google is limiting requests. Try again later."),
  unavailable: msg("Google Drive could not be reached."),
  storage: msg("Google Drive data could not be saved."),
};

const IMPORT_REASON_MESSAGES: Readonly<Record<SpaceDriveImportReason, string>> = {
  unsupported_type: msg("This file type can't be imported."),
  too_large: msg("This file is too large."),
  already_linked: msg("This file is already connected to a page."),
  trashed: msg("This file is in the Drive trash."),
  access_denied: msg("Google did not give access to this file."),
  api_disabled: msg("Turn on the Google Drive API and Google Docs API for your Google app."),
  limit_exceeded: msg("Too many files were picked."),
  rate_limited: msg("Google is limiting requests. Try again later."),
  download_failed: msg("The file could not be downloaded."),
  conversion_failed: msg("The file could not be turned into a page."),
  write_failed: msg("The page could not be saved."),
};

const isDriveError = Schema.is(SpaceDriveError);

export const spaceDriveErrorMessage = (error: unknown, resolve: M = mSource): string =>
  isDriveError(error)
    ? resolve(ERROR_MESSAGES[error.reason])
    : (errorDisplayMessage(error, resolve) ?? resolve(msg("Google Drive could not be reached.")));

export const spaceDriveImportReasonMessage = (
  reason: SpaceDriveImportReason,
  resolve: M = mSource,
): string => resolve(IMPORT_REASON_MESSAGES[reason]);

export type SpaceDriveImportCompleted = Extract<SpaceDriveImportEvent, { type: "completed" }>;

/**
 * Google Drive app, account, import, link and conflict state. Nothing reaches a server without
 * the `googleDrive` capability.
 */
export function createSpacesDriveAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  options: {
    readonly capabilityAtom?: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<SpaceCapability | undefined>;
    readonly pageLive: (
      environmentId: EnvironmentId,
      pageId: SpacePageId,
    ) => Atom.Atom<SpacePageLiveSignal>;
    /** Bumped after an import, which adds pages. */
    readonly pagesChanged: (
      registry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
    ) => void;
  },
) {
  const supports = (capability: SpaceCapability | undefined) =>
    spacesFeature(capability, "googleDrive");
  const supported = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    supports(
      options.capabilityAtom ? registry.get(options.capabilityAtom(environmentId)) : undefined,
    );
  const statusBump = Atom.family((_environmentId: EnvironmentId) => Atom.make(0));
  const bumpStatus = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    registry.update(statusBump(environmentId), (count) => count + 1);
  const conflictBump = Atom.family((_key: string) => Atom.make(0));

  const subscription = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:spaces:drive:link",
    tag: WS_METHODS.spacesDriveLinksSubscribe,
    idleTtlMs: 0,
  });
  const linkAtoms = Atom.family((key: string) => {
    const [environmentId, pageId] = JSON.parse(key) as [EnvironmentId, SpacePageId];
    const unlinked = AsyncResult.success<SpaceDriveLinkResult>({ pageId, link: null });
    return Atom.make((get) =>
      options.capabilityAtom && supports(get(options.capabilityAtom(environmentId)))
        ? get(subscription({ environmentId, input: { environmentId, pageId } }))
        : unlinked,
    );
  });
  /** The page's Drive link, pushed by the server; `link` is null when there is none. */
  const link = (environmentId: EnvironmentId, pageId: SpacePageId) =>
    linkAtoms(keyOf(environmentId, pageId));

  // A conflict's id changes with either version, so the list follows the link and the page.
  const conflictTriggers = Atom.family((key: string) => {
    const [environmentId, pageId] = JSON.parse(key) as [EnvironmentId, SpacePageId];
    return Atom.make((get) => {
      const current = AsyncResult.getOrElse(get(link(environmentId, pageId)), () => null)?.link;
      const live = get(options.pageLive(environmentId, pageId));
      return JSON.stringify([
        current?.state,
        current?.conflictCount,
        current?.lastSyncedAt,
        live.changeSeq + live.resyncSeq,
        get(conflictBump(key)),
      ]);
    });
  });

  const gate = <A, E2, R2>(
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    effect: Effect.Effect<A, E2, R2>,
  ) =>
    Effect.suspend((): Effect.Effect<A, E2 | EnvironmentRpcUnavailableError, R2> =>
      supported(registry, environmentId) ? effect : Effect.fail(unsupported(environmentId)),
    );

  // App, account and link commands all move what `status` reports.
  const statusChanged = (
    target: { readonly environmentId: EnvironmentId },
    registry: AtomRegistry.AtomRegistry,
  ) => Effect.sync(() => bumpStatus(registry, target.environmentId));

  const importFiles = createEnvironmentRpcStreamCommand(runtime, {
    label: "environment-data:spaces:drive:import",
    tag: WS_METHODS.spacesDriveImportStart,
    execute: (
      {
        onEvent,
        ...input
      }: SpaceDriveImportStartInput & {
        readonly onEvent?: (event: SpaceDriveImportEvent) => void;
      },
      stream,
      registry,
      environmentId,
    ) =>
      gate(
        registry,
        environmentId,
        Effect.gen(function* () {
          let completed: SpaceDriveImportCompleted | undefined;
          yield* stream(input).pipe(
            Stream.runForEach((event) =>
              Effect.sync(() => {
                if (event.type === "completed") completed = event;
                onEvent?.(event);
              }),
            ),
          );
          return (
            completed ??
            (yield* unavailable(environmentId, msg("The import stopped before it finished.")))
          );
        }).pipe(
          // A cancelled or failed import can still have added pages or an account.
          Effect.ensuring(
            Effect.sync(() => {
              bumpStatus(registry, environmentId);
              options.pagesChanged(registry, environmentId);
            }),
          ),
        ),
      ),
  });

  return {
    /** Refresh it after turning the Labs setting on or off. */
    status: createEnvironmentQueryAtomFamily(runtime, {
      ...queryOptions,
      label: "environment-data:spaces:drive:status",
      refreshTrigger: ({ environmentId }: { environmentId: EnvironmentId }) =>
        statusBump(environmentId),
      execute: Effect.fn("SpacesDrive.status")(function* (input: SpaceDriveStatusInput) {
        const registry = yield* AtomRegistry.AtomRegistry;
        return yield* gate(
          registry,
          input.environmentId,
          requestGuarded(WS_METHODS.spacesDriveStatus, input),
        );
      }),
    }),
    configureApp: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:spaces:drive:configure-app",
      tag: WS_METHODS.spacesDriveConfigureApp,
      execute: (input, registry, environmentId) =>
        gate(registry, environmentId, requestGuarded(WS_METHODS.spacesDriveConfigureApp, input)),
      onSuccess: statusChanged,
    }),
    clearApp: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:spaces:drive:clear-app",
      tag: WS_METHODS.spacesDriveClearApp,
      execute: (input, registry, environmentId) =>
        gate(registry, environmentId, requestGuarded(WS_METHODS.spacesDriveClearApp, input)),
      onSuccess: statusChanged,
    }),
    disconnectAccount: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:spaces:drive:disconnect-account",
      tag: WS_METHODS.spacesDriveAccountsDisconnect,
      execute: (input, registry, environmentId) =>
        gate(
          registry,
          environmentId,
          requestGuarded(WS_METHODS.spacesDriveAccountsDisconnect, input),
        ),
      onSuccess: statusChanged,
    }),
    /** Resolves with the `completed` event; abort the command's signal to cancel. */
    importFiles,
    submitCallback: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:spaces:drive:submit-callback",
      tag: WS_METHODS.spacesDriveImportSubmitCallback,
      execute: (input, registry, environmentId) =>
        gate(
          registry,
          environmentId,
          requestGuarded(WS_METHODS.spacesDriveImportSubmitCallback, input),
        ),
    }),
    link,
    syncNow: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:spaces:drive:sync-now",
      tag: WS_METHODS.spacesDriveLinksSyncNow,
      execute: (input, registry, environmentId) =>
        gate(registry, environmentId, requestGuarded(WS_METHODS.spacesDriveLinksSyncNow, input)),
      onSuccess: statusChanged,
    }),
    pause: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:spaces:drive:pause",
      tag: WS_METHODS.spacesDriveLinksPause,
      execute: (input, registry, environmentId) =>
        gate(registry, environmentId, requestGuarded(WS_METHODS.spacesDriveLinksPause, input)),
      onSuccess: statusChanged,
    }),
    resume: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:spaces:drive:resume",
      tag: WS_METHODS.spacesDriveLinksResume,
      execute: (input, registry, environmentId) =>
        gate(registry, environmentId, requestGuarded(WS_METHODS.spacesDriveLinksResume, input)),
      onSuccess: statusChanged,
    }),
    stop: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:spaces:drive:stop",
      tag: WS_METHODS.spacesDriveLinksStop,
      execute: (input, registry, environmentId) =>
        gate(registry, environmentId, requestGuarded(WS_METHODS.spacesDriveLinksStop, input)),
      onSuccess: statusChanged,
    }),
    conflicts: createEnvironmentQueryAtomFamily(runtime, {
      ...queryOptions,
      label: "environment-data:spaces:drive:conflicts",
      refreshTrigger: ({
        environmentId,
        input,
      }: {
        environmentId: EnvironmentId;
        input: SpaceDriveLinkInput;
      }) => conflictTriggers(keyOf(environmentId, input.pageId)),
      execute: Effect.fn("SpacesDrive.conflicts")(function* (input: SpaceDriveLinkInput) {
        const registry = yield* AtomRegistry.AtomRegistry;
        return yield* gate(
          registry,
          input.environmentId,
          requestGuarded(WS_METHODS.spacesDriveConflictsList, input),
        );
      }),
    }),
    resolveConflict: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:spaces:drive:resolve-conflict",
      tag: WS_METHODS.spacesDriveConflictsResolve,
      execute: (input, registry, environmentId) =>
        gate(
          registry,
          environmentId,
          requestGuarded(WS_METHODS.spacesDriveConflictsResolve, input),
        ),
      // A refused choice is stale, so read the list again either way.
      onSettled: (target, registry) =>
        Effect.sync(() =>
          registry.update(
            conflictBump(keyOf(target.environmentId, target.input.pageId)),
            (count) => count + 1,
          ),
        ),
    }),
  };
}
