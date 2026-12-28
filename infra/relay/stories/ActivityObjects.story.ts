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
      Story.expect("no old copy took the phone's token back", ({ ctx }) => {
        expect(ctx.activity.refusedTokens).toEqual([]);
      }),

      // Unlinking drops the content but not the proofs, so linking again can't replay one.
      Story.User.link(alice, box, { managedTunnelsEnabled: false }),
      threadsOf(alice, ["t:waiting_for_approval"]),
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
          .pipe(Effect.map((applied) => expect(applied).toBe(false))),
      ),
    );
  });

  it.effect("blocks only the account whose object can't be reached, then catches up", () => {
    const alice = Story.User.ref("user_reach_a");
    const bob = Story.User.ref("user_reach_b");
    const boxA = Story.Host.ref("env-reach-a");
    const boxB = Story.Host.ref("env-reach-b");
    return story(
      Story.User.link(alice, boxA, { managedTunnelsEnabled: false }),
      Story.User.link(bob, boxB, { managedTunnelsEnabled: false }),
      Story.do("alice's object stops answering", ({ ctx }) => {
        ctx.activity.unreachable.add(alice.userId);
      }),
      Story.advance("10 seconds"),
      Story.User.unlink(alice, boxA),
      Story.expect("the watermark moves on without alice", ({ ctx }) =>
        ctx.activity.watermark.pipe(
          Effect.map((watermark) => {
            expect(watermark).toEqual({
              provenAt: Story.DEFAULT_START_TIME + 10_000,
              waiting: [alice.userId],
            });
          }),
        ),
      ),
      Story.do("alice's object answers again", ({ ctx }) => {
        ctx.activity.unreachable.clear();
      }),
      Story.advance("10 seconds"),
      Story.do("the next round", ({ ctx }) => ctx.copyAccounts()),
      Story.expect("nobody is waiting", ({ ctx }) =>
        ctx.activity.watermark.pipe(
          Effect.map((watermark) => expect(watermark?.waiting).toEqual([])),
        ),
      ),
    );
  });

  it.effect("reaches an account behind many whose objects are broken", () => {
    const alice = Story.User.ref("user_behind");
    const box = Story.Host.ref("env-behind");
    return story(
      Story.do("60 objects are broken", ({ ctx }) =>
        Effect.promise(async () => {
          const broken = Array.from({ length: 60 }, (_, index) => `user_broken_${index}`);
          for (const userId of broken) ctx.activity.unreachable.add(userId);
          await ctx.db.insert(relayActivityAccounts).values(
            broken.map((userId) => ({
              userId,
              mode: "shadow" as const,
              generation: 1,
              // They lost a permission long ago, so they are first in line.
              revokedGeneration: 1,
              changedAt: "2026-01-01T00:00:00.000Z",
              rolloutPlace: 0,
            })),
          );
        }),
      ),
      Story.User.link(alice, box, { managedTunnelsEnabled: false }),
      Story.expect("alice's copy still arrives", ({ ctx }) =>
        ctx.activity.accounts
          .run(alice.userId, ActivityAccountStore.links)
          .pipe(Effect.map((links) => expect(links).toHaveLength(1))),
      ),
    );
  });

  it.effect("empties the object of a deleted account", () => {
    const alice = Story.User.ref("user_gone");
    const box = Story.Host.ref("env-gone");
    const phone = Story.Device.ios("ios-gone", { label: "iPhone", pushToken: "push-gone" });
    const phoneLater = Story.Device.ios("ios-gone", { label: "iPhone", pushToken: "push-new" });
    const holders = (label: string, expected: ReadonlyArray<string | undefined>) =>
      Story.expect(label, ({ ctx }) =>
        Effect.forEach(["push-gone", "push-new"], (token) =>
          ctx.activity.tokenHolder("ios", "push", token),
        ).pipe(Effect.map((found) => expect(found.map((row) => row?.userId)).toEqual(expected))),
      );
    return story(
      Story.User.link(alice, box, { managedTunnelsEnabled: false }),
      Story.User.registerDevice(alice, phone),
      Story.ok(),
      Story.Host.publishActivity(box, "t"),
      Story.ok(),
      threadsOf(alice, ["t:running"]),
      holders("the token belongs to alice", [alice.userId, undefined]),
      Story.advance("1 second"),
      Story.User.registerDevice(alice, phoneLater),
      Story.ok(),
      holders("only the new token names alice", [undefined, alice.userId]),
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
      holders("and no token names alice", [undefined, undefined]),
    );
  });
});
