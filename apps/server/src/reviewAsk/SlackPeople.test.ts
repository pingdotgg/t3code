import { describe, expect, it } from "@effect/vitest";
import {
  SlackError,
  SlackTeamId,
  SlackUserId,
  type SlackConnectionStatus,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSettings from "../serverSettings.ts";
import {
  SlackGateway,
  type SlackReadTool,
  type SlackToolArgs,
  type SlackToolResponse,
  SlackToolResponses,
} from "../slack/SlackGateway.ts";
import * as SlackService from "../slack/SlackService.ts";
import * as SlackPeople from "./SlackPeople.ts";

type Handlers = {
  readonly [T in SlackReadTool]?: (
    args: SlackToolArgs[T],
  ) => Effect.Effect<SlackToolResponse<T>, SlackError>;
};

// Decoding through the gateway's own schema keeps fields it would strip out of these tests.
const decodeUsers = Schema.decodeUnknownEffect(SlackToolResponses.slack_get_users);
const isSlackError = Schema.is(SlackError);

const member = (
  id: string,
  realName: string,
  extra: { name?: string; email?: string; displayName?: string; [key: string]: unknown } = {},
) => {
  const { email, displayName, ...rest } = extra;
  return {
    id,
    real_name: realName,
    profile: {
      ...(email === undefined ? {} : { email }),
      ...(displayName === undefined ? {} : { display_name: displayName }),
    },
    ...rest,
  };
};

const TOVE = member("U0000000011", "Tove Lindqvist", {
  name: "kestrel",
  displayName: "Tee Ell",
  email: "tove.l@example.com",
});
const SAM = member("U0000000012", "Sam Kariuki", { email: "sam.k@example.com" });

const ME = SlackUserId.make("U0000000001");
const TEAM = SlackTeamId.make("T0000000001");
const connected: SlackConnectionStatus = { _tag: "connected", userId: ME, teamId: TEAM };

const setup = Effect.fnUntraced(function* (
  respond: (args: SlackToolArgs["slack_get_users"], call: number) => unknown,
) {
  const calls: SlackToolArgs["slack_get_users"][] = [];
  const handlers: Handlers = {
    slack_get_users: (args) =>
      Effect.suspend(() => {
        calls.push(args);
        const response = respond(args, calls.length);
        return isSlackError(response)
          ? Effect.fail(response)
          : decodeUsers(response).pipe(Effect.orDie);
      }),
  };
  const gateway = SlackGateway.of({
    call(tool, args) {
      const handler = handlers[tool];
      return handler === undefined
        ? Effect.die(new Error(`Unexpected Slack tool: ${tool}`))
        : handler(args);
    },
  });
  const status = yield* Ref.make(connected);
  const context = yield* Layer.build(
    SlackPeople.layer.pipe(
      Layer.provide(Layer.succeed(SlackGateway, gateway)),
      Layer.provide(Layer.mock(SlackService.SlackService)({ status: Ref.get(status) })),
      Layer.provideMerge(ServerSettings.layerTest()),
    ),
  );
  return {
    people: Context.get(context, SlackPeople.SlackPeople),
    settings: Context.get(context, ServerSettings.ServerSettingsService),
    status,
    calls,
  };
});

const directory = (...members: ReadonlyArray<unknown>) => setup(() => ({ members }));

const ids = (found: ReadonlyArray<{ readonly slackUserId: string }>) =>
  found.map((each) => each.slackUserId);

describe("SlackPeople directory", () => {
  it.effect("follows the cursor through every page of 200", () =>
    Effect.gen(function* () {
      const { people, calls } = yield* setup((args) =>
        args.cursor === undefined
          ? { members: [TOVE], response_metadata: { next_cursor: "page-2" } }
          : { members: [SAM], response_metadata: { next_cursor: "" } },
      );

      expect(ids(yield* people.search("example.com"))).toEqual(["U0000000011", "U0000000012"]);
      expect(calls).toEqual([{ limit: 200 }, { limit: 200, cursor: "page-2" }]);
    }),
  );

  it.effect("reads the directory once per 24 hours", () =>
    Effect.gen(function* () {
      const { people, calls } = yield* directory(TOVE);

      yield* people.search("tove");
      yield* TestClock.adjust("23 hours");
      yield* people.resolve({ gitlabUsername: "tove.l", name: "Tove Lindqvist" });
      expect(calls).toHaveLength(1);

      yield* TestClock.adjust("2 hours");
      yield* people.search("tove");
      expect(calls).toHaveLength(2);
    }),
  );

  it.effect("does not cache a failed read", () =>
    Effect.gen(function* () {
      const { people } = yield* setup((_args, call) =>
        call === 1
          ? new SlackError({ reason: "failed", message: "Slack is unavailable." })
          : { members: [TOVE] },
      );

      expect(yield* people.search("tove").pipe(Effect.flip)).toMatchObject({ reason: "failed" });
      expect(ids(yield* people.search("tove"))).toEqual(["U0000000011"]);
    }),
  );
});

describe("SlackPeople directory identity", () => {
  const elsewhere = member("U0000000091", "Tove Lindqvist", { email: "tove.l@example.com" });

  it.effect.each(["command", "login", "workspace"] as const)(
    "answers from the new directory once the Slack %s changes",
    (change) =>
      Effect.gen(function* () {
        let current = TOVE;
        const { people, settings, status } = yield* setup(() => ({ members: [current] }));
        const reviewer = { gitlabUsername: "tove.l", name: "Tove Lindqvist" };
        expect(yield* people.resolve(reviewer)).toBe("U0000000011");

        current = elsewhere;
        if (change === "command") {
          yield* settings.updateSettings({ slack: { command: "other-gateway" } });
        } else {
          yield* Ref.set(status, {
            ...connected,
            ...(change === "login"
              ? { userId: SlackUserId.make("U0000000002") }
              : { teamId: SlackTeamId.make("T0000000002") }),
          });
        }

        expect(ids(yield* people.search("tove"))).toEqual(["U0000000091"]);
        expect(yield* people.resolve(reviewer)).toBe("U0000000091");
      }),
  );
});

describe("SlackPeople.search", () => {
  it.effect.each([
    ["name", "KESTREL"],
    ["real name", "lindQVIST"],
    ["display name", "tee ELL"],
    ["email", "Tove.L@"],
  ] as const)("matches the %s whatever its case", ([, query]) =>
    Effect.gen(function* () {
      const { people } = yield* directory(SAM, TOVE);

      expect(ids(yield* people.search(query))).toEqual(["U0000000011"]);
    }),
  );

  it.effect("skips bots and deleted users", () =>
    Effect.gen(function* () {
      const { people } = yield* directory(
        member("U0000000021", "Example Bot", { is_bot: true }),
        member("USLACKBOT", "Example Slackbot", { is_bot: false }),
        member("U0000000022", "Example Departed", { deleted: true }),
        member("U0000000023", "Example Present", { is_bot: false, deleted: false }),
      );

      expect(ids(yield* people.search("example"))).toEqual(["U0000000023"]);
    }),
  );

  it.effect("returns at most 20 people", () =>
    Effect.gen(function* () {
      const { people } = yield* directory(
        ...Array.from({ length: 25 }, (_, index) =>
          member(`U00000001${String(index).padStart(2, "0")}`, `Example Person ${index}`),
        ),
      );

      expect(yield* people.search("example")).toHaveLength(20);
    }),
  );
});

describe("SlackPeople.resolve", () => {
  it.effect("takes the email local part before a matching real name", () =>
    Effect.gen(function* () {
      const { people } = yield* directory(
        member("U0000000031", "Tove Lindqvist", { email: "other@example.com" }),
        member("U0000000032", "T. L.", { email: "tove.l@example.com" }),
      );

      expect(yield* people.resolve({ gitlabUsername: "tove.l", name: "Tove Lindqvist" })).toBe(
        "U0000000032",
      );
    }),
  );

  it.effect("falls back to a unique real name whatever its case", () =>
    Effect.gen(function* () {
      const { people } = yield* directory(TOVE, SAM);

      expect(yield* people.resolve({ gitlabUsername: "skariuki", name: "SAM kariuki" })).toBe(
        "U0000000012",
      );
    }),
  );

  it.effect("answers null when two members share the real name and no email matches", () =>
    Effect.gen(function* () {
      const { people } = yield* directory(
        member("U0000000041", "Sam Kariuki", { email: "first@example.com" }),
        member("U0000000042", "Sam Kariuki", { email: "second@example.com" }),
      );

      expect(yield* people.resolve({ gitlabUsername: "sam.k", name: "Sam Kariuki" })).toBeNull();
    }),
  );

  it.effect("answers null when nothing matches", () =>
    Effect.gen(function* () {
      const { people } = yield* directory(TOVE);

      expect(yield* people.resolve({ gitlabUsername: "priya.r", name: "Priya Raman" })).toBeNull();
    }),
  );
});

describe("SlackPeople.resolve with a shared email local part", () => {
  const staff = member("U0000000021", "Sam Rivera", { email: "sam@example.com" });
  const contractor = member("U0000000022", "Sam Okafor", { email: "sam@contractor.example.com" });

  it.effect.each([
    ["staff first", staff, contractor],
    ["contractor first", contractor, staff],
  ] as const)("leaves the reviewer unresolved across pages, %s", ([, first, second]) =>
    Effect.gen(function* () {
      const { people } = yield* setup((args) =>
        args.cursor === undefined
          ? { members: [first], response_metadata: { next_cursor: "page-2" } }
          : { members: [second] },
      );

      expect(yield* people.resolve({ gitlabUsername: "sam", name: "Sam Okafor" })).toBeNull();
    }),
  );
});
