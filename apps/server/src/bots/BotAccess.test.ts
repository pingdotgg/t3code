import { assert, describe, it } from "@effect/vitest";
import type { BotAccess, BotAsker } from "@t3tools/contracts/bots";

import { asksEveryWrite, decideBotAccess, mayOpenWriteWindow } from "./BotAccess.ts";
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
  it("asks everyone but the owner before each write on a team bot", () => {
    const teamBot = { kind: "team" as const };
    assert.isTrue(asksEveryWrite(relay("bryant", { operator: true }), teamBot));
    assert.isTrue(asksEveryWrite(relay("pat"), teamBot));
    assert.isTrue(asksEveryWrite({ channel: "slack", id: "U1", displayName: "Sam" }, teamBot));
    assert.isTrue(
      asksEveryWrite({ channel: BOT_CHANNEL, id: "thread:x#hop=1", displayName: "Bot" }, teamBot),
    );
    for (const owner of [
      T3_OWNER_ASKER,
      AUTOMATED_OWNER_ASKER,
      relay("me", { verifiedOwnerDm: true, operator: true }),
    ]) {
      assert.isFalse(asksEveryWrite(owner, teamBot));
    }
    assert.isFalse(asksEveryWrite(relay("pat"), { kind: "personal" }));
  });
});

describe("mayOpenWriteWindow", () => {
  it("lets only a currently listed operator open a window, never on a disabled bot", () => {
    const bot = { kind: "team" as const, enabled: true, access: listed };
    assert.isTrue(mayOpenWriteWindow(bot, relay("bryant")));
    assert.isFalse(mayOpenWriteWindow(bot, relay("pat", { operator: true })));
    assert.isFalse(mayOpenWriteWindow(bot, relay("stranger", { operator: true })));
    assert.isFalse(mayOpenWriteWindow({ ...bot, enabled: false }, relay("bryant")));
    assert.isFalse(
      mayOpenWriteWindow({ ...bot, access: { ...listed, mode: "everyone" } }, relay("bryant")),
    );
    assert.isFalse(mayOpenWriteWindow(bot, T3_OWNER_ASKER));
  });
});
