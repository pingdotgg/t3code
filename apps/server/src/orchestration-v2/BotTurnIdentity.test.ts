import { assert, it } from "@effect/vitest";
import { type BotAsker } from "@t3tools/contracts/bots";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import { TeamRelayError, type TeamRelayIdentity } from "@t3tools/contracts/teamRelay";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as BotThreads from "../bots/BotThreads.ts";
import type * as TeamRelay from "../teamRelay/TeamRelay.ts";
import { TEAM_RELAY_BOT_CHANNEL } from "../teamRelay/wakeProof.ts";
import { resolveBotTurnIdentity, sanitizeTurnDisplayName } from "./BotTurnIdentity.ts";

const messageId = MessageId.make("msg-1");

const mockRelay = (
  call: (method: string) => Effect.Effect<unknown, TeamRelayError>,
): Option.Option<TeamRelay.TeamRelay["Service"]> =>
  Option.some({
    call: (method: string) => call(method),
  } as unknown as TeamRelay.TeamRelay["Service"]);

const whoami = (identity: Partial<TeamRelayIdentity> = {}): TeamRelayIdentity => ({
  personId: "person-1",
  email: "ari@example.test",
  displayName: "Ari Lee",
  orgRole: "member",
  ...identity,
});

it("sanitizes display names and rejects blank or email-like values", () => {
  assert.strictEqual(sanitizeTurnDisplayName("  Ari\n\t\u200bLee  "), "Ari Lee");
  assert.isUndefined(sanitizeTurnDisplayName("   "));
  assert.isUndefined(sanitizeTurnDisplayName("ari@example.test"));
});

it.effect("distinguishes signed-in owner, TruSphere guest account, and automated runs", () =>
  Effect.gen(function* () {
    const member = yield* resolveBotTurnIdentity({
      botKind: "personal",
      asker: BotThreads.T3_OWNER_ASKER,
      isHelper: false,
      messageId,
      relay: mockRelay(() => Effect.succeed(whoami())),
    });
    assert.strictEqual(member.role, "owner");
    assert.strictEqual(member.trusphereState, "verified");
    assert.isTrue(member.ownerGatewayEligible);
    assert.isFalse(member.trusphereGuest);
    assert.include(member.instruction, 'signed-in owner, display name "Ari Lee"');
    assert.notInclude(member.instruction, "ari@example.test");
    assert.notInclude(member.instruction, "person-1");

    const guestOrg = yield* resolveBotTurnIdentity({
      botKind: "personal",
      asker: BotThreads.T3_OWNER_ASKER,
      isHelper: false,
      messageId,
      relay: mockRelay(() =>
        Effect.succeed(whoami({ displayName: "Casey Guest", orgRole: "single_channel_guest" })),
      ),
    });
    assert.strictEqual(guestOrg.role, "owner");
    assert.isTrue(guestOrg.trusphereGuest);
    assert.include(guestOrg.instruction, "TruSphere guest account");
    assert.include(guestOrg.instruction, '"Casey Guest"');

    const automated = yield* resolveBotTurnIdentity({
      botKind: "personal",
      asker: BotThreads.AUTOMATED_OWNER_ASKER,
      isHelper: false,
      messageId,
      relay: mockRelay(() => Effect.succeed(whoami())),
    });
    assert.strictEqual(automated.role, "owner");
    assert.isTrue(automated.ownerGatewayEligible);
    assert.include(automated.instruction, "automated turn");
    assert.include(automated.instruction, '"Ari Lee"');
  }),
);

it.effect(
  "fails closed for a verified owner DM on account switch, sign-out, disconnect, missing relay, timeout, or unverifiable id",
  () =>
    Effect.gen(function* () {
      const dmAsker: BotAsker = {
        channel: TEAM_RELAY_BOT_CHANNEL,
        id: "person-1",
        verifiedOwnerDm: true,
        displayName: "Ari OldName",
      };

      const matched = yield* resolveBotTurnIdentity({
        botKind: "personal",
        asker: dmAsker,
        isHelper: false,
        messageId,
        relay: mockRelay(() =>
          Effect.succeed(whoami({ personId: "person-1", displayName: "Ari LiveName" })),
        ),
      });
      assert.strictEqual(matched.role, "owner");
      assert.strictEqual(matched.trusphereState, "verified");
      assert.isUndefined(matched.ownerDmFailure);
      assert.isTrue(matched.ownerGatewayEligible);
      assert.include(matched.instruction, '"Ari LiveName"');
      assert.notInclude(matched.instruction, "Ari OldName");

      const switched = yield* resolveBotTurnIdentity({
        botKind: "personal",
        asker: dmAsker,
        isHelper: false,
        messageId,
        relay: mockRelay(() =>
          Effect.succeed(whoami({ personId: "person-2", displayName: "Sam NewOwner" })),
        ),
      });
      assert.strictEqual(switched.role, "guest");
      assert.strictEqual(switched.trusphereState, "account-mismatch");
      assert.strictEqual(switched.ownerDmFailure, "account-mismatch");
      assert.isFalse(switched.ownerGatewayEligible);
      assert.include(switched.instruction, "guest requester");
      assert.notInclude(switched.instruction, "Sam NewOwner");

      const signedOut = yield* resolveBotTurnIdentity({
        botKind: "personal",
        asker: dmAsker,
        isHelper: false,
        messageId,
        relay: mockRelay(() =>
          Effect.fail(
            new TeamRelayError({ reason: "refused", detail: "Unbound key", status: 403 }),
          ),
        ),
      });
      assert.strictEqual(signedOut.role, "guest");
      assert.strictEqual(signedOut.trusphereState, "not-signed-in");
      assert.strictEqual(signedOut.ownerDmFailure, "not-signed-in");
      assert.isFalse(signedOut.ownerGatewayEligible);
      assert.include(signedOut.instruction, "could not verify");
      assert.notInclude(signedOut.instruction, "Ari OldName");

      const missingRelay = yield* resolveBotTurnIdentity({
        botKind: "personal",
        asker: dmAsker,
        isHelper: false,
        messageId,
        relay: Option.none(),
      });
      assert.strictEqual(missingRelay.role, "guest");
      assert.strictEqual(missingRelay.trusphereState, "disconnected");
      assert.strictEqual(missingRelay.ownerDmFailure, "disconnected");
      assert.isFalse(missingRelay.ownerGatewayEligible);

      const notConfigured = yield* resolveBotTurnIdentity({
        botKind: "personal",
        asker: dmAsker,
        isHelper: false,
        messageId,
        relay: mockRelay(() =>
          Effect.fail(new TeamRelayError({ reason: "not-configured", detail: "No relay URL." })),
        ),
      });
      assert.strictEqual(notConfigured.role, "guest");
      assert.strictEqual(notConfigured.trusphereState, "disconnected");
      assert.strictEqual(notConfigured.ownerDmFailure, "disconnected");
      assert.isFalse(notConfigured.ownerGatewayEligible);

      const timeoutFiber = yield* Effect.forkChild(
        resolveBotTurnIdentity({
          botKind: "personal",
          asker: dmAsker,
          isHelper: false,
          messageId,
          relay: mockRelay(() => Effect.never),
        }),
      );
      yield* TestClock.adjust("2 seconds");
      const timedOut = yield* Fiber.join(timeoutFiber);
      assert.strictEqual(timedOut.role, "guest");
      assert.strictEqual(timedOut.trusphereState, "unreachable");
      assert.strictEqual(timedOut.ownerDmFailure, "unreachable");
      assert.isFalse(timedOut.ownerGatewayEligible);

      const blankPersonId = yield* resolveBotTurnIdentity({
        botKind: "personal",
        asker: dmAsker,
        isHelper: false,
        messageId,
        relay: mockRelay(() => Effect.succeed(whoami({ personId: "   " }))),
      });
      assert.strictEqual(blankPersonId.role, "guest");
      assert.strictEqual(blankPersonId.trusphereState, "unverifiable");
      assert.strictEqual(blankPersonId.ownerDmFailure, "unverifiable");
      assert.isFalse(blankPersonId.ownerGatewayEligible);

      // A delegated helper spawned by a verified owner DM must also fail closed after account switch.
      const staleHelper = yield* resolveBotTurnIdentity({
        botKind: "personal",
        asker: dmAsker,
        isHelper: true,
        messageId,
        relay: mockRelay(() =>
          Effect.succeed(whoami({ personId: "person-2", displayName: "Sam NewOwner" })),
        ),
      });
      assert.strictEqual(staleHelper.role, "helper");
      assert.strictEqual(staleHelper.ownerDmFailure, "account-mismatch");
      assert.isFalse(staleHelper.ownerGatewayEligible);

      const liveHelper = yield* resolveBotTurnIdentity({
        botKind: "personal",
        asker: dmAsker,
        isHelper: true,
        messageId,
        relay: mockRelay(() => Effect.succeed(whoami({ personId: "person-1" }))),
      });
      assert.strictEqual(liveHelper.role, "helper");
      assert.isUndefined(liveHelper.ownerDmFailure);
      assert.isFalse(liveHelper.ownerGatewayEligible);
      assert.notInclude(liveHelper.instruction, "Ari Lee");
    }),
);

it.effect("provides usable disconnected fallbacks for not-configured, unbound, and timeout", () =>
  Effect.gen(function* () {
    const notConfigured = yield* resolveBotTurnIdentity({
      botKind: "personal",
      asker: BotThreads.T3_OWNER_ASKER,
      isHelper: false,
      messageId,
      relay: mockRelay(() =>
        Effect.fail(new TeamRelayError({ reason: "not-configured", detail: "No relay URL." })),
      ),
    });
    assert.strictEqual(notConfigured.role, "owner");
    assert.strictEqual(notConfigured.trusphereState, "disconnected");
    assert.isTrue(notConfigured.ownerGatewayEligible);
    assert.include(notConfigured.instruction, "could not verify");
    assert.include(notConfigured.instruction, "Settings → Messaging");

    const unbound = yield* resolveBotTurnIdentity({
      botKind: "personal",
      asker: BotThreads.T3_OWNER_ASKER,
      isHelper: false,
      messageId,
      relay: mockRelay(() =>
        Effect.fail(
          new TeamRelayError({ reason: "refused", detail: "Key not bound.", status: 403 }),
        ),
      ),
    });
    assert.strictEqual(unbound.trusphereState, "not-signed-in");
    assert.include(unbound.instruction, "could not verify");

    const fiber = yield* Effect.forkChild(
      resolveBotTurnIdentity({
        botKind: "personal",
        asker: BotThreads.T3_OWNER_ASKER,
        isHelper: false,
        messageId,
        relay: mockRelay(() => Effect.never),
      }),
    );
    yield* TestClock.adjust("2 seconds");
    const timedOut = yield* Fiber.join(fiber);
    assert.strictEqual(timedOut.trusphereState, "unreachable");
    assert.include(timedOut.instruction, "could not verify");
    assert.include(timedOut.instruction, "Continue helping");
  }),
);

it.effect(
  "distinguishes team, guest, and helper turns without calling whoami for non-local askers",
  () =>
    Effect.gen(function* () {
      let calls = 0;
      const relay = mockRelay(() =>
        Effect.sync(() => {
          calls++;
          return whoami({ displayName: "Host Owner" });
        }),
      );

      const helper = yield* resolveBotTurnIdentity({
        botKind: "personal",
        asker: BotThreads.T3_OWNER_ASKER,
        isHelper: true,
        messageId,
        relay,
      });
      assert.strictEqual(helper.role, "helper");
      assert.isFalse(helper.ownerGatewayEligible);
      assert.include(helper.instruction, "delegated helper");
      assert.notInclude(helper.instruction, "Host Owner");

      const guestOnPersonal = yield* resolveBotTurnIdentity({
        botKind: "personal",
        asker: { channel: "team-relay", id: "visitor-1", displayName: "Visitor" },
        isHelper: false,
        messageId,
        relay,
      });
      assert.strictEqual(guestOnPersonal.role, "guest");
      assert.isFalse(guestOnPersonal.ownerGatewayEligible);
      assert.include(
        guestOnPersonal.instruction,
        'guest requester (not your owner), display name "Visitor"',
      );
      assert.notInclude(guestOnPersonal.instruction, "Host Owner");

      const teamChannelMember = yield* resolveBotTurnIdentity({
        botKind: "team",
        asker: {
          channel: TEAM_RELAY_BOT_CHANNEL,
          id: "person-member",
          guest: false,
          displayName: "Jordan",
        },
        isHelper: false,
        messageId,
        relay,
      });
      assert.strictEqual(teamChannelMember.role, "team");
      assert.isFalse(teamChannelMember.ownerGatewayEligible);
      assert.isFalse(teamChannelMember.trusphereGuest);
      assert.include(
        teamChannelMember.instruction,
        'team channel requester, display name "Jordan"',
      );
      assert.notInclude(teamChannelMember.instruction, "could not verify whether");
      assert.notInclude(teamChannelMember.instruction, "Host Owner");

      const teamChannelGuest = yield* resolveBotTurnIdentity({
        botKind: "team",
        asker: {
          channel: TEAM_RELAY_BOT_CHANNEL,
          id: "person-guest",
          guest: true,
          displayName: "External Guest",
        },
        isHelper: false,
        messageId,
        relay,
      });
      assert.strictEqual(teamChannelGuest.role, "guest");
      assert.isFalse(teamChannelGuest.ownerGatewayEligible);
      assert.isTrue(teamChannelGuest.trusphereGuest);
      assert.include(
        teamChannelGuest.instruction,
        'team bot turn is for a guest requester, display name "External Guest"',
      );
      assert.include(
        teamChannelGuest.instruction,
        "do not assume internal team membership or permissions",
      );

      // When guest/membership status is missing on a team-relay wake, do not assume internal membership.
      const teamChannelUnknownRole = yield* resolveBotTurnIdentity({
        botKind: "team",
        asker: {
          channel: TEAM_RELAY_BOT_CHANNEL,
          id: "person-unknown",
          displayName: "Riley",
        },
        isHelper: false,
        messageId,
        relay,
      });
      assert.strictEqual(teamChannelUnknownRole.role, "team");
      assert.isFalse(teamChannelUnknownRole.ownerGatewayEligible);
      assert.isUndefined(teamChannelUnknownRole.trusphereGuest);
      assert.include(
        teamChannelUnknownRole.instruction,
        'team channel requester, display name "Riley"',
      );
      assert.include(
        teamChannelUnknownRole.instruction,
        "do not assume internal team membership or permissions",
      );

      assert.strictEqual(calls, 0);

      const teamLocalMember = yield* resolveBotTurnIdentity({
        botKind: "team",
        asker: BotThreads.T3_OWNER_ASKER,
        isHelper: false,
        messageId,
        relay,
      });
      assert.strictEqual(teamLocalMember.role, "team");
      assert.isFalse(teamLocalMember.ownerGatewayEligible);
      assert.include(
        teamLocalMember.instruction,
        'signed-in team member, display name "Host Owner"',
      );
      assert.include(teamLocalMember.instruction, "shared team conversation");
      assert.strictEqual(calls, 1);

      const teamLocalGuest = yield* resolveBotTurnIdentity({
        botKind: "team",
        asker: BotThreads.T3_OWNER_ASKER,
        isHelper: false,
        messageId,
        relay: mockRelay(() =>
          Effect.succeed(whoami({ displayName: "Morgan Guest", orgRole: "multi_channel_guest" })),
        ),
      });
      assert.strictEqual(teamLocalGuest.role, "guest");
      assert.isFalse(teamLocalGuest.ownerGatewayEligible);
      assert.include(
        teamLocalGuest.instruction,
        'signed-in TruSphere guest, display name "Morgan Guest"',
      );
    }),
);
