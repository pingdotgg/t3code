import { describe, expect, it } from "@effect/vitest";
import { eq } from "drizzle-orm";
import * as Effect from "effect/Effect";

import { rolloutPlace } from "../src/activity/accountCopy.ts";
import {
  relayActivityAccounts,
  relayAgentActivityRows,
  relayMobileDevices,
} from "../src/persistence/schema.ts";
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
/** The threads on the last card that was sent. */
const expectCard = (label: string, titles: ReadonlyArray<string>) =>
  Story.expect(`the card ${label}`, ({ ctx }) => {
    const card = decode(ctx.http.apnsRequests.at(-1)!.bodyText).aps["content-state"]!.props;
    const { activities } = JSON.parse(card) as {
      readonly activities: ReadonlyArray<{ readonly threadTitle: string }>;
    };
    expect(activities.map((activity) => activity.threadTitle).toSorted()).toEqual(titles);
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
        Story.External.setApnsResponder(() => Effect.interrupt),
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

  /** Changes the rollout without letting the feed run until everyone has moved. */
  const rollout = (percent: number) =>
    Story.do(`${percent}% of accounts belong on objects`, ({ ctx }) =>
      Effect.gen(function* () {
        ctx.rollout.objectsPercent = percent;
        yield* ctx.copyAccounts();
      }),
    );
  /** Runs steps at one exact moment of the next copy. */
  const during = (
    moment: "beforeCopy" | "afterHandBack",
    ...steps: ReadonlyArray<Story.StoryStep>
  ) =>
    Story.do("something happens while the next copy is under way", (state) =>
      Effect.sync(() => {
        state.ctx.activity.faults[moment] = Effect.gen(function* () {
          state.ctx.activityFeed.stopped = true;
          for (const step of steps) yield* step.run(state);
          state.ctx.activityFeed.stopped = false;
        }).pipe(Effect.orDie);
      }),
    );
  const refusing = Story.External.setApnsResponder(() => new Response("{}", { status: 503 }));
  const working = Story.External.setApnsResponder(undefined);
  const waits = (threadId: string, threadTitle: string, options = {}) =>
    Story.Host.publishActivity(box, threadId, {
      threadTitle,
      phase: "waiting_for_approval",
      ...options,
    });
  const devicesInPostgres = (label: string, expected: ReadonlyArray<string>) =>
    Story.expect(label, ({ ctx }) =>
      Effect.promise(() => ctx.db.select().from(relayMobileDevices)).pipe(
        Effect.map((rows) =>
          expect(
            rows.map((row) => `${row.userId} ${row.deviceId} ${row.pushToken}`).toSorted(),
          ).toEqual(expected),
        ),
      ),
    );
  const late = Story.Device.ios("ios-late", { label: "Late phone", pushToken: "push-late" });

  it.effect("keeps an alert until the phone rang, whatever else happens", () =>
    story(
      ...setUp,
      Story.Activity.moveAccountsTo("objects"),
      ...deliver(),
      forgetPushes,

      Story.do("a token's owner restarts", ({ ctx }) => {
        ctx.activity.faults.ownerFailures = 1;
      }),
      waits("two", "Two"),
      Story.ok(),
      ...deliver(),
      Story.advance("5 seconds"),
      ...deliver(),
      expectAlerts("both devices ring", ["la-card: Two", "push-plain: Two"]),

      // The thread waits for something else before the first alert got through.
      Story.Host.publishActivity(box, "two", { threadTitle: "Two" }),
      ...deliver(),
      forgetPushes,
      refusing,
      waits("two", "Two"),
      ...deliver(),
      Story.Host.publishActivity(box, "two", { threadTitle: "Two", phase: "waiting_for_input" }),
      ...deliver(),
      working,
      forgetPushes,
      Story.advance("1 minute"),
      ...deliver(),
      expectAlerts("both ring for what it waits for now", ["la-card: Two", "push-plain: Two"]),

      // A busy thread doesn't use up another thread's attempts.
      Story.Host.publishActivity(box, "two", { threadTitle: "Two" }),
      ...deliver(),
      refusing,
      waits("two", "Two"),
      ...Array.from({ length: 12 }, () => [
        Story.Host.publishActivity(box, "busy", { threadTitle: "Busy" }),
        ...deliver(),
        Story.advance("500 millis"),
      ]).flat(),
      working,
      forgetPushes,
      Story.advance("1 minute"),
      ...deliver(),
      expectAlerts("both ring once Apple answers", ["la-card: Two", "push-plain: Two"]),

      // After a long outage, an alert that never had its turn isn't too old to try.
      refusing,
      ...["Three", "Four", "Five"].flatMap((title) => [
        waits(title, title),
        Story.advance("1 second"),
      ]),
      ...Array.from({ length: 5 }, () => [Story.advance("40 seconds"), ...deliver()]).flat(),
      working,
      forgetPushes,
      ...Array.from({ length: 2 }, () => [Story.advance("1 minute"), ...deliver()]).flat(),
      Story.expect("the phone rings for the ones that waited behind it", (state) => {
        expect(pushesTo(state, ["push-plain"])).toEqual(["push-plain: Four", "push-plain: Five"]);
      }),
    ),
  );

  it.effect("rings for a result that the card can't show", () =>
    story(
      Story.User.link(alice, box, { managedTunnelsEnabled: false, liveActivitiesEnabled: false }),
      Story.User.registerDevice(alice, card),
      Story.Activity.moveAccountsTo("objects"),
      Story.User.registerLiveActivity(alice, card, "la-card"),
      Story.Host.publishActivity(box, "one", { threadTitle: "One", phase: "completed" }),
      ...deliver(),
      expectAlerts("at once", ["push-card: One"]),
      Story.advance("3 minutes"),
      ...deliver(),
      Story.expect("and the empty card ends", (state) => {
        expect(pushesTo(state)).toEqual(["push-card: One", "la-card: ended"]);
      }),
    ),
  );

  it.effect("keeps updating a card that the app registered again before the move", () =>
    story(
      ...setUp,
      Story.advance("5 minutes"),
      Story.User.registerLiveActivity(alice, card, "la-card"),
      Story.ok(),
      Story.Activity.moveAccountsTo("objects"),
      ...deliver(),
      forgetPushes,
      waits("one", "One"),
      ...deliver(),
      expectAlerts("the alert arrives on the card", ["la-card: One", "push-plain: One"]),
    ),
  );

  it.effect("forgets a question that was answered while the phones were signed out", () =>
    story(
      ...setUp,
      Story.Host.publishActivity(box, "two", { threadTitle: "Two", phase: "waiting_for_approval" }),
      Story.ok(),
      ...deliver(),
      Story.User.unregisterDevice(alice, card),
      Story.ok(),
      Story.User.unregisterDevice(alice, plain),
      Story.ok(),
      // Nobody is to be told, so the shadow hears of neither.
      Story.Host.publishActivity(box, "two", { threadTitle: "Two" }),
      Story.ok(),
      Story.Host.publishActivity(box, "two", { threadTitle: "Two", phase: "completed" }),
      Story.ok(),
      // By now Postgres has deleted the finished thread, so the start copy can't name it.
      Story.advance("31 minutes"),
      Story.cron(),
      Story.User.exchangeDpop(alice),
      Story.ok(),
      Story.User.registerDevice(alice, card),
      Story.ok(),
      Story.User.registerLiveActivity(alice, card, "la-card"),
      Story.ok(),
      Story.Activity.moveAccountsTo("objects"),
      forgetPushes,
      Story.advance("4 minutes"),
      Story.Host.publishActivity(box, "one", { threadTitle: "One" }),
      Story.ok(),
      ...deliver(),
      expectCard("shows only what still runs", ["One"]),
    ),
  );

  it.effect("doesn't bring back a question that was answered while the object sent", () =>
    story(
      ...setUp,
      Story.Host.publishActivity(box, "two", { threadTitle: "Two", phase: "waiting_for_approval" }),
      Story.ok(),
      ...deliver(),
      Story.Activity.moveAccountsTo("objects"),
      Story.Host.publishActivity(box, "two", { threadTitle: "Two" }),
      Story.ok(),
      Story.Host.publishActivity(box, "two", { threadTitle: "Two", phase: "completed" }),
      Story.ok(),
      ...deliver(),
      // By now the object has deleted the finished thread, so it hands nothing back for it.
      Story.advance("61 minutes"),
      ...deliver(),
      Story.Activity.moveAccountsTo("postgres"),
      ...deliver(),
      forgetPushes,
      Story.advance("1 minute"),
      Story.Host.publishActivity(box, "one", { threadTitle: "One" }),
      Story.ok(),
      ...deliver(),
      expectAlerts("nothing rings again", []),
      expectCard("shows only what still runs", ["One"]),
    ),
  );

  it.effect(
    "keeps open questions and no answered ones through a rollback and a second move",
    () => {
      const publish = (thread: string, phase?: "waiting_for_approval" | "completed") => [
        Story.Host.publishActivity(box, thread, {
          threadTitle: thread,
          ...(phase === undefined ? {} : { phase }),
        }),
        Story.ok(),
      ];
      const answer = (thread: string) => [...publish(thread), ...publish(thread, "completed")];
      /** The next update from a running thread sends a card with everything the sender remembers. */
      const expectQuiet = (label: string, titles: ReadonlyArray<string>) => [
        forgetPushes,
        Story.advance("1 minute"),
        ...publish("running"),
        ...deliver(),
        expectAlerts(`${label}: nothing rings again`, []),
        expectCard(label, titles),
      ];
      return story(
        ...setUp,
        ...publish("one", "completed"),
        ...publish("answered-at-object", "waiting_for_approval"),
        ...publish("asked-at-postgres", "waiting_for_approval"),
        ...deliver(),
        Story.Activity.moveAccountsTo("objects"),
        ...answer("answered-at-object"),
        ...publish("asked-at-object", "waiting_for_approval"),
        ...deliver(),
        // Long enough for the object to delete the finished thread.
        Story.advance("61 minutes"),
        ...deliver(),

        Story.Activity.moveAccountsTo("postgres"),
        ...deliver(),
        ...expectQuiet("after the rollback", ["asked-at-object", "asked-at-postgres", "running"]),
        ...answer("asked-at-postgres"),
        ...deliver(),
        Story.advance("61 minutes"),
        Story.cron(),

        Story.Activity.moveAccountsTo("objects"),
        ...expectQuiet("after the second move", ["asked-at-object", "running"]),
        ...answer("asked-at-object"),
        ...deliver(),
        Story.advance("61 minutes"),
        ...deliver(),

        Story.Activity.moveAccountsTo("postgres"),
        ...expectQuiet("after the second rollback", ["running"]),
      );
    },
  );

  it.effect("goes back without a trace when an account never started", () =>
    story(
      ...setUp,
      rollout(100),
      Story.User.registerDevice(alice, late),
      Story.ok(),
      Story.User.unregisterDevice(alice, plain),
      Story.ok(),
      Story.Activity.moveAccountsTo("postgres"),
      devicesInPostgres("Postgres kept its own devices", [
        "user_move ios-card push-card",
        "user_move ios-late push-late",
      ]),
      forgetPushes,
      waits("one", "One"),
      Story.ok(),
      ...deliver(),
      expectAlerts("the next alert rings", ["la-card: One", "push-late: One"]),
    ),
  );

  it.effect("remembers phones that sign in or out while the account moves", () =>
    story(
      ...setUp,
      rollout(100),
      Story.advance("50 seconds"),
      during(
        "beforeCopy",
        Story.User.registerDevice(alice, late),
        Story.User.unregisterDevice(alice, plain),
      ),
      Story.Activity.moveAccountsTo("objects"),
      ...deliver(),
      forgetPushes,
      waits("one", "One"),
      ...deliver(),
      expectAlerts("the object has both changes", ["la-card: One", "push-late: One"]),

      // On the way back, with an alert that Apple still refuses.
      Story.advance("1 second"),
      Story.Host.publishActivity(box, "one", { threadTitle: "One" }),
      ...deliver(),
      forgetPushes,
      refusing,
      waits("one", "One"),
      ...deliver(),
      rollout(0),
      Story.User.unregisterDevice(alice, late),
      Story.User.registerDevice(alice, plain),
      working,
      forgetPushes,
      Story.advance("1 minute"),
      ...deliver(),
      expectAlerts("a phone that signed out stays silent", ["la-card: One"]),
      during("afterHandBack", Story.User.unregisterDevice(alice, card)),
      Story.Activity.moveAccountsTo("postgres"),
      devicesInPostgres("and doesn't come back", ["user_move ios-plain push-plain"]),
    ),
  );

  it.effect("never takes a phone from the account it signed in to last", () => {
    const bob = Story.User.ref("user_on_postgres");
    const signedInByBob = Story.Device.ios("ios-plain", { label: "iPad", pushToken: "push-plain" });
    return story(
      ...setUp,
      Story.Activity.moveAccountsTo("objects"),
      Story.advance("1 second"),
      // Alice's sign-out never reached T3 Connect.
      Story.User.registerDevice(bob, signedInByBob),
      Story.ok(),
      Story.Activity.moveAccountsTo("postgres"),
      devicesInPostgres("bob keeps the token", [
        "user_move ios-card push-card",
        "user_move ios-plain null",
        "user_on_postgres ios-plain push-plain",
      ]),
      forgetPushes,
      waits("one", "Secret"),
      Story.ok(),
      ...deliver(),
      expectAlerts("only alice's own phone rings", ["la-card: Secret"]),
    );
  });

  it.effect("never sends to a phone whose new account has its own object", () => {
    // The account with the later place goes back first.
    const [second, first] = [
      Story.User.ref("user_place_a"),
      Story.User.ref("user_place_b"),
    ].toSorted((a, b) => rolloutPlace(a.userId) - rolloutPlace(b.userId)) as [
      Story.UserRef,
      Story.UserRef,
    ];
    const other = Story.Host.ref("env-other");
    const shared = (deviceId: string) =>
      Story.Device.ios(deviceId, { label: "Shared iPad", pushToken: "push-shared" });
    return story(
      Story.User.link(first, box, { managedTunnelsEnabled: false }),
      Story.User.link(second, other, { managedTunnelsEnabled: false }),
      Story.Activity.moveAccountsTo("objects"),
      Story.User.registerDevice(first, shared("ios-first")),
      Story.ok(),
      Story.advance("1 second"),
      Story.User.registerDevice(second, shared("ios-second")),
      Story.ok(),
      rollout(rolloutPlace(first.userId)),
      Story.advance("10 seconds"),
      Story.Activity.sendDue(),
      devicesInPostgres("the first account comes back without the token", [
        `${first.userId} ios-first null`,
      ]),
      waits("one", "Secret"),
      Story.ok(),
      ...deliver(),
      expectAlerts("so its alerts reach nobody else", []),
    );
  });

  it.effect("leaves a machine's threads and proofs with the account that has it now", () => {
    const users = [Story.User.ref("user_place_a"), Story.User.ref("user_place_b")].toSorted(
      (a, b) => rolloutPlace(a.userId) - rolloutPlace(b.userId),
    );
    const [moved, stays] = [users[0]!, users[1]!];
    return story(
      Story.User.link(moved, box, { managedTunnelsEnabled: false }),
      Story.Host.publishActivity(box, "one", { threadTitle: "One" }),
      Story.do("only the first account moves", ({ ctx }) => {
        ctx.rollout.objectsPercent = rolloutPlace(moved.userId) + 1;
      }),
      ...Array.from({ length: 8 }, () => [
        Story.advance("10 seconds"),
        Story.Activity.sendDue(),
      ]).flat(),
      Story.Host.publishActivity(box, "one", { threadTitle: "One", jti: "at-object" }),
      Story.ok(),
      Story.User.link(stays, box, { managedTunnelsEnabled: false }),
      Story.Host.publishActivity(box, "one", { threadTitle: "One", jti: "at-object" }),
      Story.status(429),
      Story.advance("2 minutes"),
      Story.Host.publishActivity(box, "one", { threadTitle: "Now", jti: "at-postgres" }),
      Story.ok(),
      Story.Activity.moveAccountsTo("postgres"),
      Story.Host.publishActivity(box, "one", { threadTitle: "Now", jti: "at-postgres" }),
      Story.status(401, { reason: "replayed_nonce" }),
      Story.expect("the thread is still there", ({ ctx }) =>
        Effect.promise(() => ctx.db.select().from(relayAgentActivityRows)).pipe(
          Effect.map((rows) =>
            expect(rows.map((row) => row.stateJson?.threadTitle)).toEqual(["Now"]),
          ),
        ),
      ),
    );
  });

  it.effect("brings an account back even after its alarm got lost", () =>
    story(
      ...setUp,
      Story.Activity.moveAccountsTo("objects"),
      ...deliver(),
      forgetPushes,
      refusing,
      waits("one", "One"),
      ...deliver(),
      Story.do("the platform gives up on the alarm", ({ ctx }) => {
        ctx.activity.alarms.clear();
      }),
      working,
      forgetPushes,
      Story.advance("1 minute"),
      Story.Activity.moveAccountsTo("postgres"),
      expectAlerts("the owed alerts were sent", ["la-card: One", "push-plain: One"]),
      Story.expect("and Postgres sends again", ({ ctx }) =>
        Effect.promise(() => ctx.db.select().from(relayActivityAccounts)).pipe(
          Effect.map((rows) => expect(rows.map((row) => row.mode)).toEqual(["shadow"])),
        ),
      ),
    ),
  );
});
