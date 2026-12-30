/** Brings what the bubbles' threads do to the board. */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as TandemBoardLogic from "./TandemBoard.ts";
import type { BubbleEvent, TandemBubbleError, TandemBubbles } from "./TandemBubbles.ts";
import type { TandemQueue } from "./TandemQueue.ts";

export const warnPromote = (threadId: ThreadId) =>
  Effect.catch((cause: TandemBubbleError) =>
    Effect.logWarning("Tandem could not promote a bubble", { threadId, cause }),
  );

interface Session {
  readonly state: SubscriptionRef.SubscriptionRef<TandemBoardLogic.SessionState>;
  readonly bubbles: TandemBubbles["Service"];
  readonly queue: TandemQueue["Service"];
  readonly tell: (line: string, bubbleId?: string) => Effect.Effect<void>;
  readonly carryOut: (
    effects: ReadonlyArray<TandemBoardLogic.SessionEffect>,
    finished: boolean,
  ) => Effect.Effect<void>;
}

/** For the session to run under its lock, one event at a time. */
export const make = ({ state, bubbles, queue, tell, carryOut }: Session) =>
  Effect.fnUntraced(function* (event: BubbleEvent) {
    if (event.kind === "started") yield* queue.admit(event.threadId);
    const now = yield* SubscriptionRef.get(state);
    const bubble = TandemBoardLogic.bubbleOfThread(now, event.threadId);
    if (bubble === undefined || !TandemBoardLogic.isOwned(bubble)) return;
    const label = `${bubble.id} (${bubble.goal})`;
    switch (event.kind) {
      case "stepped":
        if (now.work.get(bubble.id)?.stepped !== true) {
          yield* SubscriptionRef.set(state, TandemBoardLogic.stepped(now, bubble.id));
        }
        return;
      case "started":
        yield* SubscriptionRef.set(state, TandemBoardLogic.resumed(now, bubble, event.own));
        return;
      case "changed-code":
        yield* bubbles.promote(event.threadId).pipe(warnPromote(event.threadId));
        return;
      case "promoted": {
        const applied = TandemBoardLogic.promoted(
          now,
          bubble,
          DateTime.formatIso(yield* DateTime.now),
        );
        yield* SubscriptionRef.set(state, applied.state);
        yield* carryOut(applied.effects, false);
        return;
      }
      case "needs-user":
        yield* SubscriptionRef.set(state, TandemBoardLogic.needsUser(now, bubble));
        yield* tell(`${label} is waiting for the user's ${event.what}`, bubble.id);
        return;
      case "run": {
        const status =
          event.status === "completed"
            ? "Done"
            : event.status === "failed"
              ? "Failed"
              : event.status === "interrupted" || event.status === "cancelled"
                ? "Stopped"
                : undefined;
        if (status === undefined || bubble.status === status) return;
        const at = yield* Clock.currentTimeMillis;
        const did = status === "Done" ? TandemBoardLogic.did(now, bubble.id, at) : now;
        yield* SubscriptionRef.set(state, TandemBoardLogic.landed(did, bubble.id, status));
        yield* queue.unfavour(event.threadId);
        yield* tell(
          event.limit === undefined
            ? `${label}: ${status.toLowerCase()}`
            : `${label} stopped: its model reached its usage limit${
                event.limit.resetAt === null ? "" : `, which resets at ${event.limit.resetAt}`
              }`,
          bubble.id,
        );
      }
    }
  });
