import { assert, it } from "@effect/vitest";
import type { TeamRelayPersonStatus } from "@t3tools/contracts/teamRelayPeople";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSettings from "../serverSettings.ts";
import * as SignedHttpClient from "../signedHttp/SignedHttpClient.ts";
import * as TeamRelayChat from "./TeamRelayChat.ts";
import * as TeamRelayPeople from "./TeamRelayPeople.ts";

const BASE = "https://trusphere.example.test";
const key = (n: number) => n.toString(16).padStart(64, "0");
const ADA = key(1);
const BEN = key(2);

interface World {
  readonly requests: Array<{ method: string; path: string; body: unknown }>;
  readonly published: Array<TeamRelayPersonStatus | null>;
  credential: boolean;
  respond: (method: string, path: string, body: unknown) => Response;
}

/** TruSphere's card before the profile-card additions. */
const legacyCard = (pubkey: string, name: string) => ({
  pubkey,
  name,
  title: "Engineer",
  department: { name: "Engineering" },
  manager: null,
  timeZone: null,
  avatarUrl: null,
});

const fullCard = (pubkey: string) => ({
  ...legacyCard(pubkey, "Ada Lovelace"),
  preferredName: "Ada",
  pronouns: "she/her",
  pronunciation: "AY-duh",
  timeZone: "America/Detroit",
  email: "ada@example.test",
  workPhone: "+1 555 0100",
  mobilePhone: null,
  hireDate: "2024-02-06",
  location: "Remote",
  aboutMe: "Engines.",
  links: [
    { label: "Zoom", url: "https://zoom.example.test/ada" },
    { label: "Sneaky", url: "javascript:alert(1)" },
  ],
  directReportsCount: 2,
  status: { emoji: "🗓️", text: "In a meeting", expiresAt: "2000-01-01T00:00:00.000Z", dnd: false },
});

const myProfile = {
  pronouns: "she/her",
  pronunciation: null,
  aboutMe: null,
  links: [],
  timeZone: "America/Detroit",
  showMobile: true,
  mobilePhoneOnFile: true,
  status: null,
};

const newWorld = (respond: World["respond"]): World => ({
  requests: [],
  published: [],
  credential: true,
  respond,
});

type Settings = ServerSettings.ServerSettingsService["Service"];

const newSettings = (
  overrides: Parameters<typeof ServerSettings.ServerSettingsService.layerTest>[0] = {},
) =>
  Effect.provide(
    Effect.service(ServerSettings.ServerSettingsService),
    ServerSettings.ServerSettingsService.layerTest(overrides),
  );

const harness = (world: World, settings?: Settings) =>
  TeamRelayPeople.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        settings
          ? Layer.succeed(ServerSettings.ServerSettingsService, settings)
          : ServerSettings.ServerSettingsService.layerTest(),
        SignedHttpClient.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(
                SignedHttpClient.SignedHttpCredential,
                SignedHttpClient.SignedHttpCredential.of({
                  baseUrl: Effect.succeedSome(BASE),
                  authorize: () =>
                    Effect.sync(() =>
                      world.credential ? Option.some({ authorization: "signed" }) : Option.none(),
                    ),
                  isDeadCredentialCode: () => false,
                  forget: () => Effect.void,
                }),
              ),
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) =>
                  Effect.sync(() => {
                    const path = new URL(request.url).pathname;
                    const body =
                      request.body._tag === "Uint8Array"
                        ? JSON.parse(new TextDecoder().decode(request.body.body))
                        : undefined;
                    world.requests.push({ method: request.method, path, body });
                    return HttpClientResponse.fromWeb(
                      request,
                      world.respond(request.method, path, body),
                    );
                  }),
                ),
              ),
            ),
          ),
        ),
        Layer.succeed(
          TeamRelayChat.TeamRelayChat,
          // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork test from before the rule; TeamRelayChat has no in-memory layer yet.
          TeamRelayChat.TeamRelayChat.of({
            overview: Effect.die("not in this test"),
            history: () => Effect.die("not in this test"),
            subscribe: () => Stream.empty,
            act: () => Effect.die("not in this test"),
            postAsAgent: () => Effect.die("not in this test"),
            personSession: Effect.die("not in this test"),
            publishStatus: (status) =>
              Effect.sync(() => {
                world.published.push(status);
                return true;
              }),
          }),
        ),
      ),
    ),
  );

const run = <A, E>(
  world: World,
  use: (people: TeamRelayPeople.TeamRelayPeople["Service"]) => Effect.Effect<A, E>,
  settings?: Settings,
) =>
  Effect.flatMap(TeamRelayPeople.TeamRelayPeople, use).pipe(
    Effect.provide(harness(world, settings)),
  );

const cardsReply = (body: unknown) =>
  Response.json({
    success: true,
    data: {
      cards: (body as { pubkeys: string[] }).pubkeys.map((pubkey) =>
        pubkey === ADA ? fullCard(pubkey) : legacyCard(pubkey, `Person ${pubkey.slice(-3)}`),
      ),
    },
  });

it.effect("batches cards by 100, caches them, and reads TruSphere's older card shape", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-12-15T12:00:00Z"));
    const world = newWorld((_method, _path, body) => cardsReply(body));
    const keys = Array.from({ length: 150 }, (_, index) => key(index + 1));
    const first = yield* run(world, (people) =>
      Effect.gen(function* () {
        const first = yield* people.cards(keys);
        const again = yield* people.cards([ADA, BEN]);
        return { first, again };
      }),
    );
    assert.strictEqual(world.requests.length, 2);
    assert.deepStrictEqual(
      world.requests.map((request) => (request.body as { pubkeys: string[] }).pubkeys.length),
      [100, 50],
    );
    assert.strictEqual(world.requests[0]?.path, "/api/v1/trucode/people/cards");
    assert.strictEqual(first.first.source, "trusphere");
    assert.strictEqual(first.first.cards.length, 150);
    const ada = first.again.cards.find((card) => card.pubkey === ADA)!;
    assert.strictEqual(ada.preferredName, "Ada");
    // Only https links survive, and a lapsed status reads as none.
    assert.deepStrictEqual(ada.links, [{ label: "Zoom", url: "https://zoom.example.test/ada" }]);
    assert.strictEqual(ada.status, null);
    const ben = first.again.cards.find((card) => card.pubkey === BEN)!;
    assert.deepStrictEqual(
      { email: ben.email, links: ben.links, status: ben.status, reports: ben.directReportsCount },
      { email: null, links: [], status: null, reports: 0 },
    );
  }),
);

it.effect("falls back to relay-only when TruSphere has the flag off or isn't connected", () =>
  Effect.gen(function* () {
    const off = newWorld(() =>
      Response.json({ success: false, error: { code: "NOT_FOUND" } }, { status: 404 }),
    );
    const offResult = yield* run(off, (people) =>
      Effect.gen(function* () {
        const cards = yield* people.cards([ADA]);
        // Asked again within five minutes: no second request.
        yield* people.cards([ADA]);
        const profile = yield* people.profile(ADA);
        return { cards, profile };
      }),
    );
    assert.deepStrictEqual(offResult.cards, { source: "relay-only", cards: [] });
    assert.deepStrictEqual(offResult.profile, { source: "relay-only", profile: null });
    assert.strictEqual(off.requests.length, 1);

    const signedOut = newWorld(() => Response.json({}));
    signedOut.credential = false;
    const result = yield* run(signedOut, (people) => people.cards([ADA]));
    assert.deepStrictEqual(result, { source: "relay-only", cards: [] });
    assert.strictEqual(signedOut.requests.length, 0);
  }),
);

it.effect("saves own profile edits and publishes a status change on the relay", () =>
  Effect.gen(function* () {
    let stored = { ...myProfile };
    const world = newWorld((method, path, body) => {
      if (path === "/api/v1/trucode/people/me/profile" && method === "PATCH")
        stored = { ...stored, ...(body as object) };
      if (path === "/api/v1/trucode/people/me/profile")
        // As TruSphere answers: the card coworkers see, plus the editable settings.
        return Response.json({
          success: true,
          data: {
            profile: { pubkey: ADA, name: "Ada", pronouns: stored.pronouns },
            settings: stored,
          },
        });
      return Response.json({ success: false }, { status: 500 });
    });
    const status = {
      emoji: "🌴",
      text: "Vacationing",
      expiresAt: null,
      dnd: false,
    };
    const result = yield* run(world, (people) =>
      Effect.gen(function* () {
        const before = yield* people.myProfile;
        const edited = yield* people.updateMyProfile({
          aboutMe: "Hello",
          links: [{ label: "Zoom", url: "https://zoom.example.test/me" }],
        });
        const withStatus = yield* people.updateMyProfile({ status });
        const cleared = yield* people.updateMyProfile({ status: null });
        const after = yield* people.myProfile;
        return { before, edited, withStatus, cleared, after };
      }),
    );
    assert.strictEqual(result.before.source, "trusphere");
    // showMobile lives only in the settings: reading the card would lose it.
    assert.strictEqual(result.before.profile?.showMobile, true);
    assert.strictEqual(result.edited.showMobile, true);
    assert.strictEqual(result.edited.aboutMe, "Hello");
    assert.deepStrictEqual(result.withStatus.status, status);
    assert.strictEqual(result.cleared.status, null);
    assert.deepStrictEqual(result.after.profile?.links, [
      { label: "Zoom", url: "https://zoom.example.test/me" },
    ]);
    // Only the status changes go to the relay, in order.
    assert.deepStrictEqual(world.published, [status, null]);
    assert.deepStrictEqual(
      world.requests.filter((r) => r.method === "PATCH").map((r) => r.body),
      [
        { aboutMe: "Hello", links: [{ label: "Zoom", url: "https://zoom.example.test/me" }] },
        { status },
        { status: null },
      ],
    );
  }),
);

it.effect("reports TruSphere's validation refusal in words", () =>
  Effect.gen(function* () {
    const world = newWorld(() =>
      Response.json({ success: false, error: { code: "VALIDATION_ERROR" } }, { status: 400 }),
    );
    const failure = yield* run(world, (people) =>
      people.updateMyProfile({ links: [{ label: "x", url: "https://x.test" }] }).pipe(Effect.flip),
    );
    assert.strictEqual(failure.reason, "refused");
    assert.match(failure.detail, /https/);
    assert.deepStrictEqual(world.published, []);
  }),
);

/** TruSphere saving whatever it is sent. */
const echoWorld = () => {
  let stored = { ...myProfile };
  return newWorld((method, _path, body) => {
    if (method === "PATCH") stored = { ...stored, ...(body as object) };
    return Response.json({ success: true, data: { settings: stored } });
  });
};

const dndOf = (settings: Settings) =>
  settings.getSettings.pipe(
    Effect.map((current) => ({
      on: current.messagingDoNotDisturb,
      fromStatus: current.messagingDoNotDisturbFromStatus,
    })),
  );

const NOW = Date.parse("2026-12-15T12:00:00Z");
const busy = (expiresAt: string | null): TeamRelayPersonStatus => ({
  emoji: "📅",
  text: "Focus time",
  expiresAt,
  dnd: true,
});
const lunch: TeamRelayPersonStatus = { emoji: "🥪", text: "Lunch", expiresAt: null, dnd: false };

it.effect("a Do Not Disturb status turns Do Not Disturb on until the status clears", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const settings = yield* newSettings();
    const seen = yield* run(
      echoWorld(),
      (people) =>
        Effect.gen(function* () {
          yield* people.updateMyProfile({ status: lunch });
          const plain = yield* dndOf(settings);
          yield* people.updateMyProfile({ status: busy(null) });
          const on = yield* dndOf(settings);
          yield* people.updateMyProfile({ status: null });
          const cleared = yield* dndOf(settings);
          yield* people.updateMyProfile({ status: busy(null) });
          // Replacing it with a status without Do Not Disturb also ends it.
          yield* people.updateMyProfile({ status: lunch });
          const replaced = yield* dndOf(settings);
          return { plain, on, cleared, replaced };
        }),
      settings,
    );
    assert.deepStrictEqual(seen, {
      plain: { on: false, fromStatus: null },
      on: { on: true, fromStatus: { until: null } },
      cleared: { on: false, fromStatus: null },
      replaced: { on: false, fromStatus: null },
    });
  }),
);

it.effect("status Do Not Disturb ends when the status lapses, even across a restart", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const until = "2026-12-15T12:30:00.000Z";

    const settings = yield* newSettings();
    yield* run(
      echoWorld(),
      (people) =>
        Effect.gen(function* () {
          yield* people.updateMyProfile({ status: busy(until) });
          assert.deepStrictEqual(yield* dndOf(settings), { on: true, fromStatus: { until } });
          yield* TestClock.adjust("30 minutes");
          assert.deepStrictEqual(yield* dndOf(settings), { on: false, fromStatus: null });
        }),
      settings,
    );

    const later = "2026-12-15T13:30:00.000Z";
    const restarted = yield* newSettings();
    // The first server stops while the status is still up.
    yield* run(echoWorld(), (people) => people.updateMyProfile({ status: busy(later) }), restarted);
    yield* run(
      echoWorld(),
      () =>
        Effect.gen(function* () {
          yield* Effect.yieldNow;
          yield* TestClock.adjust("59 minutes");
          assert.deepStrictEqual(yield* dndOf(restarted), {
            on: true,
            fromStatus: { until: later },
          });
          yield* TestClock.adjust("2 minutes");
          assert.deepStrictEqual(yield* dndOf(restarted), { on: false, fromStatus: null });
        }),
      restarted,
    );
  }),
);

it.effect("leaves a Do Not Disturb the person turned on through the whole status", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const settings = yield* newSettings({ messagingDoNotDisturb: true });
    const until = "2026-12-15T12:10:00.000Z";
    const seen = yield* run(
      echoWorld(),
      (people) =>
        Effect.gen(function* () {
          yield* people.updateMyProfile({ status: busy(until) });
          const during = yield* dndOf(settings);
          yield* TestClock.adjust("10 minutes");
          const lapsed = yield* dndOf(settings);
          yield* people.updateMyProfile({ status: busy(null) });
          yield* people.updateMyProfile({ status: null });
          const cleared = yield* dndOf(settings);
          return { during, lapsed, cleared };
        }),
      settings,
    );
    const own = { on: true, fromStatus: null };
    assert.deepStrictEqual(seen, { during: own, lapsed: own, cleared: own });
  }),
);

it.effect("a person switching Do Not Disturb by hand takes it over from the status", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const settings = yield* newSettings();
    const seen = yield* run(
      echoWorld(),
      (people) =>
        Effect.gen(function* () {
          yield* people.updateMyProfile({ status: busy(null) });
          yield* settings.updateSettings({ messagingDoNotDisturb: false });
          yield* settings.updateSettings({ messagingDoNotDisturb: true });
          yield* people.updateMyProfile({ status: null });
          return yield* dndOf(settings);
        }),
      settings,
    );
    assert.deepStrictEqual(seen, { on: true, fromStatus: null });
  }),
);

it.effect("a timed Do Not Disturb ends on time, whatever happens to the status meanwhile", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const until = "2026-12-15T12:30:00.000Z";
    const timed = { on: true, fromStatus: { until, timed: true as const } };
    const settings = yield* newSettings();
    yield* run(
      echoWorld(),
      (people) =>
        Effect.gen(function* () {
          yield* Effect.yieldNow;
          yield* settings.updateSettings({
            messagingDoNotDisturb: true,
            messagingDoNotDisturbFromStatus: timed.fromStatus,
          });
          yield* people.updateMyProfile({ status: busy(null) });
          yield* people.updateMyProfile({ status: null });
          assert.deepStrictEqual(yield* dndOf(settings), timed);
          yield* TestClock.adjust("29 minutes");
          assert.deepStrictEqual(yield* dndOf(settings), timed);
          yield* TestClock.adjust("1 minute");
          assert.deepStrictEqual(yield* dndOf(settings), { on: false, fromStatus: null });
        }),
      settings,
    );
  }),
);
