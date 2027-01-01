import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  sessionGrantsScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { GuestShareListResult } from "@t3tools/contracts/guestShare";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { mSource, msg, type M } from "gt-i18n";

import { toServerClock } from "./clock.ts";
import type { EnvironmentPresentation } from "./connection/presentation.ts";
import { formatExpiresInLabel } from "./relativeTime.ts";

type GuestShare = GuestShareListResult["shares"][number];

/** A thread with a guest link that still works. */
export interface SharedThread extends GuestShare {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly canStop: boolean;
}

/** A connected environment whose shared threads couldn't be read. */
export interface UnreadSharedThreads {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly error: unknown;
  readonly retrying: boolean;
}

export interface SharedThreads {
  readonly threads: ReadonlyArray<SharedThread>;
  readonly unread: ReadonlyArray<UnreadSharedThreads>;
}

/** By this client's clock, so environments compare. Non-expiring links go first; older ones that don't say go last. */
const linkEndMs = ({ environmentId, expiresAt }: SharedThread) =>
  expiresAt === undefined
    ? 0
    : expiresAt === null
      ? Number.MAX_SAFE_INTEGER
      : Date.parse(expiresAt) - toServerClock(environmentId, 0);

/**
 * The shared threads of several environments as one list, the newest link first. Environments that
 * are off, offline, too old to list them or closed to this client are left out.
 */
export function createSharedThreadsAtom(input: {
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly sessionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
  readonly guestShares: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: {};
  }) => Atom.Atom<AsyncResult.AsyncResult<GuestShareListResult, unknown>>;
}): (environmentIds: ReadonlyArray<EnvironmentId>) => Atom.Atom<SharedThreads> {
  const family = Atom.family((ids: string) =>
    Atom.make((get): SharedThreads => {
      const presentations = get(input.presentationsAtom);
      const threads: SharedThread[] = [];
      const unread: UnreadSharedThreads[] = [];
      for (const environmentId of JSON.parse(ids) as ReadonlyArray<EnvironmentId>) {
        const presentation = presentations.get(environmentId);
        if (
          presentation === undefined ||
          !presentation.entry.enabled ||
          presentation.connection.phase !== "connected" ||
          presentation.serverConfig?.environment.capabilities.guestShareList !== true
        ) {
          continue;
        }
        const session = AsyncResult.getOrElse(
          get(input.sessionStateAtom(environmentId)),
          () => null,
        );
        if (session === null || !sessionGrantsScope(session, AuthOrchestrationReadScope)) continue;
        const { label } = presentation.entry.target;
        const result = get(input.guestShares({ environmentId, input: {} }));
        if (result._tag === "Failure") {
          unread.push({
            environmentId,
            label,
            error: Cause.squash(result.cause),
            retrying: result.waiting,
          });
          continue;
        }
        const canStop = sessionGrantsScope(session, AuthOrchestrationOperateScope);
        for (const share of AsyncResult.getOrElse(result, () => null)?.shares ?? []) {
          threads.push({
            ...share,
            key: `${environmentId}:${share.threadId}`,
            environmentId,
            environmentLabel: label,
            canStop,
          });
        }
      }
      threads.sort((left, right) => linkEndMs(right) - linkEndMs(left));
      return { threads, unread };
    }).pipe(Atom.withLabel(`client:shared-threads:${ids}`)),
  );
  return (environmentIds) => family(JSON.stringify(environmentIds));
}

/** Who the link is with. */
export const guestLinkStatus = (guestName: string | null, resolve: M = mSource): string =>
  guestName === null
    ? resolve(msg("Guest link active"))
    : resolve(msg`${{ guestName }} is a guest`);

/** When the link ends, to the minute, or null when it doesn't expire or the environment doesn't say. */
export function guestLinkEnd(
  environmentId: EnvironmentId,
  expiresAt: string | null | undefined,
  nowMs: number,
  resolve: M = mSource,
): string | null {
  if (expiresAt === undefined || expiresAt === null) return null;
  const minute = 60_000;
  const endMs = Date.parse(expiresAt);
  const minutesLeft = Math.ceil((endMs - toServerClock(environmentId, nowMs)) / minute);
  return formatExpiresInLabel(expiresAt, endMs - minutesLeft * minute, resolve);
}

/** The one line under a shared thread's title. */
export function sharedThreadLine(
  thread: SharedThread,
  /** Set while the list covers several environments. */
  named: boolean,
  nowMs: number,
  resolve: M = mSource,
): string {
  const status =
    guestLinkEnd(thread.environmentId, thread.expiresAt, nowMs, resolve) ??
    guestLinkStatus(thread.guestName, resolve);
  return named ? `${thread.environmentLabel} · ${status}` : status;
}

/** What a tap on a shared thread shows under its title. */
export function sharedThreadDetails(
  thread: SharedThread,
  nowMs: number,
  resolve: M = mSource,
): string {
  const end = guestLinkEnd(thread.environmentId, thread.expiresAt, nowMs, resolve);
  return [guestLinkStatus(thread.guestName, resolve), thread.environmentLabel, end]
    .filter((part) => part !== null)
    .join("\n");
}
