import { useAtomValue } from "@effect/atom-react";
import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { whenLaunchFresh } from "../lib/launchSettled";
import { environmentSession, sessionHasScope } from "./session";

const launchFreshResultAtom = Atom.make(Effect.promise(whenLaunchFresh)).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:launch-fresh:result"),
);

/**
 * Turns true once a launch had time to show its live rows. Requests and database reads that the
 * first list can do without wait for it: they would hold up those rows.
 */
export const launchFreshAtom = Atom.make((get) =>
  AsyncResult.isSuccess(get(launchFreshResultAtom)),
).pipe(Atom.keepAlive, Atom.withLabel("mobile:launch-fresh"));

const NOTHING_WAITS_ATOM = Atom.make(true).pipe(Atom.withLabel("mobile:launch-fresh:not-waiting"));

/** `launchFreshAtom` for a component. One with nothing to ask passes false and does not redraw. */
export const useLaunchFresh = (waits = true): boolean =>
  useAtomValue(waits ? launchFreshAtom : NOTHING_WAITS_ATOM);

// Their session is loaded, so to go on reading it costs nothing. Letting go when the last queued
// message is sent would stop what else the answer allowed, such as an upload for a draft.
const askedDuringLaunch = new Set<EnvironmentId>();

/**
 * The environments whose session grants `scope`. Each session is an HTTP request, so a launch asks
 * only the `urgent` ones, which have queued messages to send, until its live rows are in.
 */
export function environmentsGranting(
  get: Atom.AtomContext,
  scope: AuthEnvironmentScope,
  environmentIds: Iterable<EnvironmentId>,
  urgent: { has(environmentId: EnvironmentId): boolean },
): ReadonlySet<EnvironmentId> {
  const fresh = get(launchFreshAtom);
  const granting = new Set<EnvironmentId>();
  for (const environmentId of environmentIds) {
    if (!fresh) {
      if (urgent.has(environmentId)) askedDuringLaunch.add(environmentId);
      if (!askedDuringLaunch.has(environmentId)) continue;
    }
    if (sessionHasScope(get(environmentSession.sessionStateAtom(environmentId)), scope)) {
      granting.add(environmentId);
    }
  }
  return granting;
}
