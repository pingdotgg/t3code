import { describe, expect, it } from "@effect/vitest";
import { eq } from "drizzle-orm";
import * as Effect from "effect/Effect";

import { relayActivityAccounts, relayMobileDevices } from "../src/persistence/schema.ts";
import * as Story from "../testkit/story/Story.ts";

interface Push {
  readonly aps: {
    readonly event?: string;
    readonly alert?: { readonly title: string };
    readonly "content-state"?: { readonly props: string };
  };
}
const decode = (text: string) => JSON.parse(text) as Push;

/** Every push so far as `token: alert title`, or `token: card` for a silent one. */
const pushesTo = (state: Story.StoryState, tokens?: ReadonlyArray<string>) =>
  state.ctx.http.apnsRequests.flatMap((request) => {
    const token = request.url.split("/").at(-1)!;
    if (tokens !== undefined && !tokens.includes(token)) return [];
    const { aps } = decode(request.bodyText);
    return [`${token}: ${aps.alert?.title ?? (aps.event === "end" ? "ended" : "card")}`];
  });
const alertsTo = (state: Story.StoryState) =>
  pushesTo(state).filter((push) => !push.endsWith(": card") && !push.endsWith(": ended"));

const expectAlerts = (label: string, expected: ReadonlyArray<string>) =>
  Story.expect(label, (state) => {
    expect(alertsTo(state).toSorted()).toEqual([...expected].toSorted());
  });
/** APNs takes the request, but the connection drops before its answer arrives. */
const lostAnswer = () =>
  new Response(
    new ReadableStream({ start: (controller) => controller.error(new Error("connection lost")) }),
  );
const forgetPushes = Story.External.clearRecorded("apns");
/** Sends whatever either side has to send. */
const deliver = () => [Story.drainApns(), Story.Activity.sendDue()];

describe("Spec: Moving Accounts to Activity Objects and Back", () => {
  const story = Story.make({ name: "activity-cutover" });
  const alice = Story.User.ref("user_move");
  const box = Story.Host.ref("env-move");
  const card = Story.Device.ios("ios-card", { label: "Card phone", pushToken: "push-card" });
  const plain = Story.Device.ios("ios-plain", {
    label: "Push-only iPad",
    pushToken: "push-plain",
    preferences: { liveActivitiesEnabled: false },
  });
  const setUp = [
    Story.User.link(alice, box, { managedTunnelsEnabled: false }),
    Story.User.registerDevice(alice, card),
    Story.ok(),
    Story.User.registerDevice(alice, plain),
    Story.ok(),
    Story.User.registerLiveActivity(alice, card, "la-card"),
    Story.ok(),
    Story.Host.publishActivity(box, "one", { threadTitle: "One" }),
    Story.ok(),
    ...deliver(),
    forgetPushes,
  ];

  it.effect("has one sender at every point of a move there and back, and rings once", () =>
    story(
      ...setUp,
      // Postgres decides this one, so Postgres sends it, even though the account moves first.
      Story.Host.publishActivity(box, "one", { threadTitle: "One", phase: "waiting_for_approval" }),
      Story.ok(),
      Story.Activity.moveAccountsTo("objects"),
      ...deliver(),
      expectAlerts("both devices ring once", ["la-card: One", "push-plain: One"]),
      Story.expect("Postgres queues nothing more", ({ ctx }) => {
        expect(ctx.queues.apnsJobs).toEqual([]);
      }),

      forgetPushes,
      Story.advance("5 seconds"),
      Story.Host.publishActivity(box, "two", {
        threadTitle: "Two",
        phase: "waiting_for_input",
        jti: "used-at-object",
      }),
      Story.ok(),
      Story.expect("the object decides, not the queue", ({ ctx }) => {
        expect(ctx.queues.apnsJobs).toEqual([]);
      }),
      ...deliver(),
      expectAlerts("the object rings each device once", ["la-card: Two", "push-plain: Two"]),
      Story.Host.publishActivity(box, "two", { threadTitle: "Two", jti: "used-at-object" }),
      Story.status(401, { reason: "replayed_nonce" }),

      // A phone that signs in while the object sends is still there after the move back.
      Story.User.registerDevice(
        alice,
        Story.Device.ios("ios-late", { label: "Late phone", pushToken: "push-late" }),
      ),
      Story.ok(),
      Story.User.listDevices(alice, "v2"),
      Story.response("the list comes from the object", (res) => {
        const { devices } = res.body as { readonly devices: ReadonlyArray<{ deviceId: string }> };
        expect(devices.map((device) => device.deviceId).toSorted()).toEqual([
          "ios-card",
          "ios-late",
          "ios-plain",
        ]);
      }),
      ...deliver(),
      forgetPushes,
      Story.Activity.moveAccountsTo("postgres"),
      Story.expect("Postgres has every device again", ({ ctx }) =>
        Effect.promise(() =>
          ctx.db
            .select()
            .from(relayMobileDevices)
            .where(eq(relayMobileDevices.userId, alice.userId)),
        ).pipe(
          Effect.map((rows) => {
            expect(rows.map((row) => `${row.deviceId} ${row.pushToken}`).toSorted()).toEqual([
              "ios-card push-card",
              "ios-late push-late",
              "ios-plain push-plain",
            ]);
          }),
        ),
      ),
      expectAlerts("the move back rings nothing", []),
      Story.Host.publishActivity(box, "two", { threadTitle: "Two", jti: "used-at-object" }),
      Story.status(401, { reason: "replayed_nonce" }),
      Story.Host.publishActivity(box, "one", { threadTitle: "One", phase: "completed" }),
      Story.ok(),
      ...deliver(),
      expectAlerts("Postgres rings each device once", [
        "la-card: One",
        "push-late: One",
        "push-plain: One",
      ]),
    ),
  );

  it.effect(
    "sends only the newest card, and repeats an alert only when it surely did not arrive",
    () =>
      story(
        ...setUp,
        Story.Activity.moveAccountsTo("objects"),
        Story.advance("4 minutes"),
        ...deliver(),
        forgetPushes,
        ...["starting", "running", "starting", "running"].flatMap((phase) => [
          Story.Host.publishActivity(box, "two", {
            threadTitle: "Two",
            phase: phase as "starting" | "running",
          }),
          Story.ok(),
        ]),
        ...deliver(),
        Story.expect("four publishes became one card", (state) => {
          expect(pushesTo(state)).toEqual(["la-card: card"]);
        }),

        // APNs is busy: nothing arrived, so the alert is sent again.
        forgetPushes,
        Story.External.setApnsResponder(() => new Response("{}", { status: 503 })),
        Story.Host.publishActivity(box, "two", {
          threadTitle: "Two",
          phase: "waiting_for_approval",
        }),
        Story.ok(),
        ...deliver(),
        Story.External.setApnsResponder(undefined),
        forgetPushes,
        Story.advance("1 second"),
        ...deliver(),
        expectAlerts("the alert arrives on the next try", ["la-card: Two", "push-plain: Two"]),

        // No answer from APNs: it may have rung, so only the card is sent again.
        Story.Host.publishActivity(box, "two", { threadTitle: "Two" }),
        Story.ok(),
        ...deliver(),
        forgetPushes,
        Story.External.setApnsResponder(lostAnswer),
        Story.Host.publishActivity(box, "two", { threadTitle: "Two", phase: "waiting_for_input" }),
        Story.ok(),
        ...deliver(),
        Story.External.setApnsResponder(undefined),
        forgetPushes,
        Story.advance("1 minute"),
        ...deliver(),
        Story.expect("the card comes again without ringing", (state) => {
          expect(pushesTo(state)).toEqual(["la-card: card"]);
        }),

        // The object dies in the middle of a send. It can't know whether the phone rang.
        Story.Host.publishActivity(box, "two", { threadTitle: "Two" }),
        Story.ok(),
        ...deliver(),
        forgetPushes,
        Story.External.setApnsResponder(() => Effect.die(new Error("object restarted"))),
        Story.Host.publishActivity(box, "two", {
          threadTitle: "Two",
          phase: "waiting_for_approval",
        }),
        Story.ok(),
        Story.do("the send is cut off", ({ ctx }) =>
          Effect.asVoid(Effect.exit(ctx.activity.fireAlarms)),
        ),
        Story.External.setApnsResponder(undefined),
        Story.expect("only one device was reached", (state) => {
          expect(alertsTo(state)).toHaveLength(1);
        }),
        ...deliver(),
        expectAlerts("each device rings once at most", ["la-card: Two", "push-plain: Two"]),

        // A dead card token moves the alert to the phone's push token.
        Story.Host.publishActivity(box, "two", { threadTitle: "Two" }),
        Story.ok(),
        ...deliver(),
        forgetPushes,
        Story.External.setApnsResponder((request) =>
          request.url.endsWith("la-card")
            ? new Response('{"reason":"Unregistered"}', { status: 410 })
            : new Response("{}", { status: 200 }),
        ),
        Story.Host.publishActivity(box, "two", { threadTitle: "Two", phase: "completed" }),
        Story.ok(),
        ...deliver(),
        Story.advance("1 second"),
        ...deliver(),
        Story.External.setApnsResponder(undefined),
        Story.expect("the phone rings through its push token", (state) => {
          expect(pushesTo(state, ["push-card", "push-plain"]).toSorted()).toEqual([
            "push-card: Two",
            "push-plain: Two",
          ]);
        }),
      ),
  );

  it.effect("stops when it can't prove a machine is still linked, and catches up afterwards", () =>
    story(
      ...setUp,
      Story.Activity.moveAccountsTo("objects"),
      Story.advance("4 minutes"),
      ...deliver(),
      forgetPushes,
      Story.Host.publishActivity(box, "two", { threadTitle: "Two", phase: "waiting_for_approval" }),
      Story.ok(),
      Story.Activity.setFeed(false),
      Story.advance("30 seconds"),
      Story.do("the alarm fires with an old copy", ({ ctx }) => ctx.activity.fireAlarms),
      expectAlerts("nothing is sent", []),
      Story.Host.publishActivity(box, "three"),
      Story.status(429),
      Story.Activity.setFeed(true),
      Story.Activity.sendDue(),
      Story.advance("5 seconds"),
      ...deliver(),
      expectAlerts("the owed alert follows", ["la-card: Two", "push-plain: Two"]),

      // Unlinking takes the machine's threads off the card and withdraws what is still owed.
      forgetPushes,
      Story.Host.publishActivity(box, "four", { threadTitle: "Four", phase: "waiting_for_input" }),
      Story.ok(),
      Story.User.unlink(alice, box),
      ...deliver(),
      Story.expect("only the end of the card is sent", (state) => {
        expect(pushesTo(state)).toEqual(["la-card: ended"]);
      }),
    ),
  );

  it.effect("never sends to a phone that signed in to another account", () => {
    const bob = Story.User.ref("user_other");
    const signedInByBob = Story.Device.ios("ios-plain", { label: "iPad", pushToken: "push-plain" });
    return story(
      ...setUp,
      Story.Activity.moveAccountsTo("objects"),
      Story.advance("1 second"),
      // Bob has no machine, so his account stays on Postgres and Alice's object hears nothing.
      Story.User.registerDevice(bob, signedInByBob),
      Story.ok(),
      forgetPushes,
      Story.Host.publishActivity(box, "secret", {
        threadTitle: "Secret",
        phase: "waiting_for_approval",
      }),
      Story.ok(),
      ...deliver(),
      expectAlerts("only Alice's own phone rings", ["la-card: Secret"]),
    );
  });

  it.effect("starts an account once, even when the feed never hears that it did", () => {
    const second = Story.Host.ref("env-second");
    return story(
      ...setUp,
      Story.do("replies get lost", ({ ctx }) => {
        ctx.activity.losesReplies.add(alice.userId);
      }),
      Story.Activity.moveAccountsTo("objects"),
      Story.do("replies arrive again", ({ ctx }) => {
        ctx.activityFeed.stopped = true;
        ctx.activity.losesReplies.clear();
      }),
      Story.Host.publishActivity(box, "two", {
        threadTitle: "Two",
        phase: "waiting_for_approval",
        jti: "once",
      }),
      Story.ok(),
      // The link changes before the next round, so the feed sends a newer copy to an object that it
      // thinks has not started.
      Story.User.link(alice, second, { managedTunnelsEnabled: false }),
      Story.Activity.setFeed(true),
      ...deliver(),
      expectAlerts("the accepted alert is still sent", ["la-card: Two", "push-plain: Two"]),
      Story.Host.publishActivity(box, "two", { threadTitle: "Two", jti: "once" }),
      Story.status(401, { reason: "replayed_nonce" }),
    );
  });

  it.effect("drops cards that Postgres still had queued", () => {
    const pixel = Story.Device.android("android-card", { label: "Pixel", pushToken: "fcm-card" });
    const expectCards = (label: string, apns: ReadonlyArray<string>, fcm: number) =>
      Story.expect(label, (state) => {
        expect(pushesTo(state)).toEqual(apns);
        expect(state.ctx.http.fcmRequests).toHaveLength(fcm);
      });
    return story(
      ...setUp,
      Story.User.registerDevice(alice, pixel),
      Story.ok(),
      Story.drainFcm(),
      Story.advance("1 minute"),
      forgetPushes,
      Story.External.clearRecorded("fcm"),
      Story.Host.publishActivity(box, "one", { threadTitle: "Renamed" }),
      Story.ok(),
      Story.expect("both queues hold a card", ({ ctx }) => {
        expect([ctx.queues.apnsJobs.length, ctx.queues.fcmJobs.length]).toEqual([1, 1]);
      }),
      Story.Activity.moveAccountsTo("objects"),
      expectCards("the object sends the current card", ["la-card: card"], 1),
      Story.drainApns(),
      Story.drainFcm(),
      expectCards("the queued ones are dropped", ["la-card: card"], 1),
    );
  });

  it.effect("leaves no account's id with a token it no longer uses", () => {
    const later = Story.Device.ios("ios-plain", { label: "iPad", pushToken: "push-later" });
    const bob = Story.User.ref("user_on_postgres");
    const phone = Story.Device.ios("ios-bob", { label: "Bob's phone", pushToken: "push-bob" });
    const holders = (label: string, expected: Record<string, string>) =>
      Story.expect(label, ({ ctx }) =>
        Effect.forEach(["push-card", "push-plain", "push-later", "push-bob"], (token) =>
          ctx.activity
            .tokenHolder({ platform: "ios", kind: "push", token })
            .pipe(Effect.map((holder) => (holder?.userId ? [[token, holder.userId]] : []))),
        ).pipe(Effect.map((found) => expect(Object.fromEntries(found.flat())).toEqual(expected))),
      );
    return story(
      ...setUp,
      Story.Activity.moveAccountsTo("objects"),
      Story.advance("1 second"),
      Story.User.registerDevice(alice, later),
      Story.ok(),
      Story.User.registerDevice(bob, phone),
      Story.ok(),
      holders("only tokens an object may send to name an account", {
        "push-card": alice.userId,
        "push-later": alice.userId,
      }),
      Story.Webhook.clerk({ type: "user.deleted", data: { id: alice.userId } }),
      Story.ok(),
      Story.cron(),
      Story.Activity.sendDue(),
      holders("a deleted account is gone", {}),
    );
  });

  it.effect("refuses proofs that a machine's previous account may have used", () => {
    const bob = Story.User.ref("user_next_owner");
    return story(
      ...setUp,
      Story.Activity.moveAccountsTo("objects"),
      Story.User.link(bob, box, { managedTunnelsEnabled: false }),
      Story.Activity.moveAccountsTo("objects"),
      Story.Host.publishActivity(box, "one", { clockOffsetSeconds: -90 }),
      Story.status(429),
      Story.Host.publishActivity(box, "one"),
      Story.ok(),
    );
  });

  it.effect("keeps an account paused while its object can't hand it back", () =>
    story(
      ...setUp,
      Story.Activity.moveAccountsTo("objects"),
      Story.do("the object stops answering", ({ ctx }) => {
        ctx.activity.unreachable.add(alice.userId);
      }),
      Story.Activity.moveAccountsTo("postgres"),
      forgetPushes,
      Story.Host.publishActivity(box, "two", { threadTitle: "Two", phase: "waiting_for_approval" }),
      Story.status(429),
      ...deliver(),
      expectAlerts("neither side sends", []),
      Story.expect("only this account holds up", ({ ctx }) =>
        ctx.activity.watermark.pipe(
          Effect.map((watermark) => expect(watermark?.waiting).toEqual([alice.userId])),
        ),
      ),
      Story.do("the object answers again", ({ ctx }) => {
        ctx.activity.unreachable.clear();
      }),
      Story.Activity.moveAccountsTo("postgres"),
      Story.expect("the account is back", ({ ctx }) =>
        Effect.promise(() => ctx.db.select().from(relayActivityAccounts)).pipe(
          Effect.map((rows) => expect(rows.map((row) => row.mode)).toEqual(["shadow"])),
        ),
      ),
      Story.Host.publishActivity(box, "two", { threadTitle: "Two", phase: "waiting_for_approval" }),
      Story.ok(),
      ...deliver(),
      expectAlerts("Postgres sends it", ["la-card: Two", "push-plain: Two"]),
    ),
  );
});
