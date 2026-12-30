/** The active organization's workspace defaults: read from the cloud, and kept for the next start. */
import {
  CabriCodeNotFoundError,
  CabriCodeOrgWorkspaceDefaults,
  type CabriCodeActiveOrgState,
} from "@t3tools/contracts/cabricodeCloud";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { managedRelaySessionAtom } from "../relay/managedRelayState.ts";
import { makeCloudClient, signedInTarget } from "./cabricodeCloudClient.ts";

const isNotFound = Schema.is(CabriCodeNotFoundError);
const Stored = Schema.fromJsonString(CabriCodeOrgWorkspaceDefaults);
const decodeStored = Schema.decodeUnknownOption(Stored);
const encodeOrgWorkspaceDefaults = Schema.encodeSync(Stored);

export const decodeOrgWorkspaceDefaults = (
  stored: string | null | undefined,
): CabriCodeOrgWorkspaceDefaults | null => Option.getOrNull(decodeStored(stored));

/** Null when no org is active, or the person is no longer in it. */
export const createRemoteOrgDefaultsAtom = <R, E, E2>(
  runtime: Atom.AtomRuntime<HttpClient.HttpClient | R, E>,
  options: {
    readonly label: string;
    readonly relayUrl: () => string;
    readonly activeOrgAtom: Atom.Atom<AsyncResult.AsyncResult<CabriCodeActiveOrgState, E2>>;
  },
) =>
  runtime
    .atom((get) =>
      Effect.gen(function* () {
        const { relayUrl, sessionJwt } = yield* signedInTarget(
          options.relayUrl(),
          get(managedRelaySessionAtom),
        );
        const { activeOrganizationId: orgId } = yield* get.result(options.activeOrgAtom);
        if (orgId === null) return null;
        const client = yield* makeCloudClient(relayUrl, sessionJwt);
        return yield* client.orgWorkspaceDefaults
          .get({ params: { orgId } })
          .pipe(Effect.catchIf(isNotFound, () => Effect.succeed(null)));
      }),
    )
    .pipe(Atom.withLabel(`${options.label}:org-workspace-defaults`));

/** Often enough to notice a change on returning to the app, without a request each time. */
const REFRESH_AFTER_MS = 5 * 60_000;

/**
 * Saves what the cloud answers whenever it differs. A failed read keeps the last answer, so a theme
 * does not go away offline, unless it is of another org than the active one, which may refuse this
 * sign-in. Forget it when the person signs out.
 */
export function followOrgDefaults(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly remoteAtom: Atom.Atom<
    AsyncResult.AsyncResult<CabriCodeOrgWorkspaceDefaults | null, unknown>
  >;
  readonly activeOrgAtom: Atom.Atom<AsyncResult.AsyncResult<CabriCodeActiveOrgState, unknown>>;
  /** Leaves out what this app has no use for. */
  readonly keep?: (defaults: CabriCodeOrgWorkspaceDefaults) => CabriCodeOrgWorkspaceDefaults;
  /** What was saved last. */
  readonly read: () => string | null;
  readonly save: (stored: string | null) => void;
  readonly now?: () => number;
}): { readonly refreshIfOld: () => void; readonly stop: () => void } {
  const { registry, remoteAtom, keep = (defaults) => defaults, read, save, now = Date.now } = input;
  let readAt = now();
  const stopActiveOrg = registry.subscribe(
    input.activeOrgAtom,
    (result) => {
      if (!AsyncResult.isSuccess(result) || result.waiting) return;
      const stored = decodeOrgWorkspaceDefaults(read());
      if (stored && stored.orgId !== result.value.activeOrganizationId) save(null);
    },
    { immediate: true },
  );
  const stopRemote = registry.subscribe(
    remoteAtom,
    (result) => {
      if (!AsyncResult.isSuccess(result) || result.waiting) return;
      readAt = now();
      const stored = result.value && encodeOrgWorkspaceDefaults(keep(result.value));
      if (stored !== read()) save(stored);
    },
    { immediate: true },
  );
  return {
    refreshIfOld: () => {
      if (now() - readAt < REFRESH_AFTER_MS || registry.get(managedRelaySessionAtom) === null)
        return;
      readAt = now();
      registry.refresh(remoteAtom);
    },
    stop: () => {
      stopActiveOrg();
      stopRemote();
    },
  };
}
