import { assert, describe, it } from "@effect/vitest";
import type { BotAccess, BotAsker } from "@t3tools/contracts";

import { asksEveryWrite, decideBotAccess } from "./BotAccess.ts";
import { AUTOMATED_OWNER_ASKER, BOT_CHANNEL, T3_OWNER_ASKER } from "./BotThreads.ts";

const relay = (id: string, marks: Partial<BotAsker> = {}): BotAsker => ({
  channel: "team-relay",
  id,
  displayName: id,
  ...marks,
});

const listed: BotAccess = {
  mode: "listed",
  people: [
    { personId: "bryant", displayName: "Bryant", level: "operator" },
    { personId: "pat", displayName: "Pat", level: "user" },
  ],
  unattendedWrites: false,
};
const team = { kind: "team" as const, access: listed };

describe("decideBotAccess", () => {
  it("refuses anyone a listed team bot doesn't name, on every channel", () => {
    assert.deepStrictEqual(decideBotAccess(team, relay("stranger")), { _tag: "refused" });
    assert.deepStrictEqual(
      decideBotAccess(team, { channel: "slack", id: "U1", displayName: "Bryant" }),
      { _tag: "refused" },
    );
    assert.deepStrictEqual(
      decideBotAccess(team, { channel: BOT_CHANNEL, id: "thread:x#hop=1", displayName: "Bot" }),
      { _tag: "refused" },
    );
  });

  it("gives a listed user today's non-owner rules and an operator the mark", () => {
    const pat = decideBotAccess(team, relay("pat", { operator: true }));
    assert.deepStrictEqual(pat, { _tag: "allowed", asker: relay("pat") });
    const bryant = decideBotAccess(team, relay("bryant"));
    assert.deepStrictEqual(bryant, { _tag: "allowed", asker: relay("bryant", { operator: true }) });
  });

  it("makes the owner an operator over Team Relay, listed or not", () => {
    const owner = decideBotAccess(team, relay("me", { verifiedOwnerDm: true }));
    assert.deepStrictEqual(owner, {
      _tag: "allowed",
      asker: relay("me", { verifiedOwnerDm: true, operator: true }),
    });
  });

  it("lets the owner's own paths through unmarked", () => {
    for (const asker of [T3_OWNER_ASKER, AUTOMATED_OWNER_ASKER]) {
      assert.deepStrictEqual(decideBotAccess(team, asker), { _tag: "allowed", asker });
    }
  });

  it("keeps today's behaviour for everyone-mode team bots and personal bots", () => {
    const everyone = { kind: "team" as const };
    // A list kept from an earlier `listed` setting gives nobody operator rights while unused.
    assert.deepStrictEqual(
      decideBotAccess({ kind: "team", access: { ...listed, mode: "everyone" } }, relay("bryant")),
      { _tag: "allowed", asker: relay("bryant") },
    );
    assert.deepStrictEqual(decideBotAccess(everyone, relay("stranger", { operator: true })), {
      _tag: "allowed",
      asker: relay("stranger"),
    });
    assert.deepStrictEqual(decideBotAccess({ kind: "personal", access: listed }, relay("bryant")), {
      _tag: "allowed",
      asker: relay("bryant"),
    });
  });
});

describe("asksEveryWrite", () => {
  it("asks before every write in an operator's turn until Unattended writes is on", () => {
    const operator = relay("bryant", { operator: true });
    assert.isTrue(asksEveryWrite(operator, {}));
    assert.isTrue(asksEveryWrite(operator, { unattendedWrites: false }));
    assert.isFalse(asksEveryWrite(operator, { unattendedWrites: true }));
    assert.isFalse(asksEveryWrite(relay("pat"), { unattendedWrites: false }));
    assert.isFalse(asksEveryWrite(T3_OWNER_ASKER, { unattendedWrites: false }));
  });
});
