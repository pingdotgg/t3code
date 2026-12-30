import type {
  CabriCodeAuthError,
  CabriCodeForbiddenError,
  CabriCodeIssueStreamEvent,
  CabriCodeNotFoundError,
} from "@t3tools/contracts/cabricodeCloud";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import type * as CloudDb from "../db.ts";
import * as IssueAccess from "./IssueAccess.ts";

interface Change {
  readonly orgId: string;
  readonly event: CabriCodeIssueStreamEvent;
}

type Ended = { readonly endedUserId: string } | { readonly endedOrgId: string };

const ACCESS_RECHECK = "25 seconds";

/** Tells an org's open clients which issues to read again. */
export class IssueStream extends Context.Service<
  IssueStream,
  {
    /**
     * Call after the change committed, or a reader could still see the old issue. `reset` is for a
     * change to a scope's configuration, which no single issue stands for.
     */
    readonly publish: (
      orgId: string,
      events: ReadonlyArray<CabriCodeIssueStreamEvent>,
    ) => Effect.Effect<void>;
    /** Ends every stream of a user whose access just ended, instead of at its next check. */
    readonly closeStreamsOf: (userId: string) => Effect.Effect<void>;
    readonly closeStreamsOfOrg: (orgId: string) => Effect.Effect<void>;
    /**
     * Ends when the caller leaves the org, is banned, or the org is suspended or starts to refuse
     * their API key, and when `credentialHolds` says that what they signed in with no longer does.
     */
    readonly open: (
      principal: IssueAccess.Principal,
      orgId: string,
      credentialHolds: Effect.Effect<boolean, CloudDb.CloudDbError>,
    ) => Effect.Effect<
      Stream.Stream<CabriCodeIssueStreamEvent>,
      CabriCodeForbiddenError | CabriCodeAuthError | CabriCodeNotFoundError | CloudDb.CloudDbError
    >;
  }
>()("@cabricode/cloud/issues/IssueStream") {}

export const layer = Layer.effect(
  IssueStream,
  Effect.gen(function* () {
    const access = yield* IssueAccess.IssueAccess;
    // shortcut: in-process, and a reader 1,000 events behind misses some until it reconnects;
    // use LISTEN/NOTIFY before running a second cloud process.
    const hub = yield* PubSub.sliding<Change | Ended>(1_000);

    return IssueStream.of({
      publish: Effect.fn("IssueStream.publish")((orgId, events) =>
        PubSub.publishAll(
          hub,
          events.map((event) => ({ orgId, event })),
        ).pipe(Effect.asVoid),
      ),
      closeStreamsOf: Effect.fn("IssueStream.closeStreamsOf")((endedUserId) =>
        PubSub.publish(hub, { endedUserId }).pipe(Effect.asVoid),
      ),
      closeStreamsOfOrg: Effect.fn("IssueStream.closeStreamsOfOrg")((endedOrgId) =>
        PubSub.publish(hub, { endedOrgId }).pipe(Effect.asVoid),
      ),
      open: Effect.fn("IssueStream.open")(function* (principal, orgId, credentialHolds) {
        const check = access.requireOrg(principal, orgId, "read");
        yield* check;
        const untilRefused = Effect.sleep(ACCESS_RECHECK).pipe(
          Effect.andThen(credentialHolds),
          Effect.flatMap((holds) => (holds ? Effect.as(check, false) : Effect.succeed(true))),
          Effect.catchTags({
            CabriCodeNotFoundError: () => Effect.succeed(true),
            CabriCodeForbiddenError: () => Effect.succeed(true),
            CabriCodeAuthError: () => Effect.succeed(true),
            // A database blip must not disconnect everyone.
            CloudDbError: () => Effect.succeed(false),
          }),
          Effect.repeat({ until: (refused) => refused }),
        );
        return Stream.unwrap(
          // Subscribed before `reset` goes out, so nothing between the two is missed.
          PubSub.subscribe(hub).pipe(
            Effect.map((subscription) =>
              Stream.make({ type: "reset" } as const).pipe(
                Stream.concat(
                  Stream.fromSubscription(subscription).pipe(
                    Stream.takeWhile((entry) =>
                      "endedUserId" in entry
                        ? entry.endedUserId !== principal.userId
                        : !("endedOrgId" in entry) || entry.endedOrgId !== orgId,
                    ),
                    Stream.filter(
                      (entry): entry is Change => "event" in entry && entry.orgId === orgId,
                    ),
                    Stream.map((entry) => entry.event),
                  ),
                ),
              ),
            ),
          ),
        ).pipe(Stream.interruptWhen(untilRefused));
      }),
    });
  }),
);
