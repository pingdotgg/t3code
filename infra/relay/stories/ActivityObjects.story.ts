import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as ActivityAccountStore from "../src/activity/ActivityAccountStore.ts";
import { relayActivityAccounts } from "../src/persistence/schema.ts";
import * as Story from "../testkit/story/Story.ts";

// Every relay story also checks, after its last step, that each account's object agrees with Postgres.
describe("Spec: Activity Objects in Shadow", () => {
  const story = Story.make({ name: "activity-objects" });

  const threadsOf = (user: Story.UserRef, expected: ReadonlyArray<string>) =>
    Story.expect(`${user.userId}'s object shows ${expected.join(", ") || "nothing"}`, ({ ctx }) =>
      ctx.activity.accounts.run(user.userId, ActivityAccountStore.cardStates).pipe(
        Effect.map((states) => {
          expect(states.map((state) => `${state.threadId}:${state.phase}`).toSorted()).toEqual(
            expected,
          );
        }),
      ),
    );

  it.effect("follows a machine between accounts and keeps refusing its used proofs", () => {
    const alice = Story.User.ref("user_shadow_a");
    const bob = Story.User.ref("user_shadow_b");
    const box = Story.Host.ref("env-shadow-1");
    const phone = Story.Device.ios("ios-shadow", { label: "iPhone", pushToken: "push-shadow" });
    return story(
      Story.User.link(alice, box, { managedTunnelsEnabled: false }),
      Story.User.registerDevice(alice, phone),
      Story.ok(),
      Story.User.registerLiveActivity(alice, phone, "la-shadow"),
      Story.ok(),
      Story.Host.publishActivity(box, "t", { jti: "first-proof" }),
      Story.ok(),
      Story.Host.publishActivity(box, "t", { phase: "waiting_for_approval" }),
      Story.ok(),
      threadsOf(alice, ["t:waiting_for_approval"]),
      Story.expect("both stores decided the same", ({ ctx }) => {
        expect(ctx.activity.comparisons.map(({ comparison }) => comparison)).toEqual([
          { status: "compared", differences: [] },
          { status: "compared", differences: [] },
        ]);
      }),

      // The phone signs in to the other account, and the machine follows.
      Story.advance("1 second"),
      Story.User.registerDevice(bob, phone),
      Story.ok(),
      Story.User.link(bob, box, { managedTunnelsEnabled: false }),
      threadsOf(alice, []),
      Story.expect("no old copy took the phone's token back", ({ ctx }) =>
        ctx.activity
          .tokenHolder({ platform: "ios", kind: "push", token: "push-shadow" })
          .pipe(Effect.map((holder) => expect(holder?.userId).toBe(bob.userId))),
      ),

      // Unlinking drops the content but not the proofs, so linking again can't replay one.
      Story.User.link(alice, box, { managedTunnelsEnabled: false }),
      Story.User.unlink(alice, box),
      threadsOf(alice, []),
      Story.User.link(alice, box, { managedTunnelsEnabled: false }),
      Story.expect("the object still refuses the first proof", ({ ctx }) =>
        ctx.activity.accounts
          .run(
            alice.userId,
            Effect.gen(function* () {
              const [link] = yield* ActivityAccountStore.links;
              return yield* ActivityAccountStore.writeThread({
                environmentId: box.id,
                environmentPublicKey: link!.environmentPublicKey,
                threadId: "t",
                state: null,
                proofJti: "first-proof",
              });
            }),
          )
          .pipe(Effect.map((written) => expect(written).toBeNull())),
      ),
    );
  });

  it.effect("empties the object of a deleted account", () => {
    const alice = Story.User.ref("user_gone");
    const box = Story.Host.ref("env-gone");
    const phone = Story.Device.ios("ios-gone", { label: "iPhone", pushToken: "push-gone" });
    return story(
      Story.User.link(alice, box, { managedTunnelsEnabled: false }),
      Story.User.registerDevice(alice, phone),
      Story.ok(),
      Story.Host.publishActivity(box, "t"),
      Story.ok(),
      threadsOf(alice, ["t:running"]),
      Story.Webhook.clerk({ type: "user.deleted", data: { id: alice.userId } }),
      Story.ok(),
      Story.cron(),
      Story.expect("nothing is left, in the object or the outbox", ({ ctx }) =>
        Effect.gen(function* () {
          yield* ctx.copyAccounts();
          const left = yield* ctx.activity.accounts.run(
            alice.userId,
            Effect.all([
              ActivityAccountStore.links,
              ActivityAccountStore.devices,
              ActivityAccountStore.cardStates,
            ]),
          );
          expect(left).toEqual([[], [], []]);
          expect(yield* Effect.promise(() => ctx.db.select().from(relayActivityAccounts))).toEqual(
            [],
          );
        }),
      ),
    );
  });
});
