import { BotId } from "@t3tools/contracts/baseSchemas";
import type { Bot } from "@t3tools/contracts/bots";
import { describe, expect, it } from "@effect/vitest";

import {
  eligiblePersonalSlackBots,
  hasPersonalSlackSearchScope,
  hasPersonalSlackSendScope,
  isPersonalSlackRoutineEnabled,
  needsPersonalSlackScopeReconnect,
  parseSafePersonalSlackAuthorizeUrl,
  withPersonalSlackRoutineBotIds,
} from "./personalSlack.ts";

describe("personalSlack shared client helpers", () => {
  it("accepts only clean https authorize URLs without credentials", () => {
    expect(
      parseSafePersonalSlackAuthorizeUrl(
        "https://api-trusphere.trulyfreehome.com/api/v1/connectors/slack/oauth/begin?ticket=abc",
      ),
    ).toBe(
      "https://api-trusphere.trulyfreehome.com/api/v1/connectors/slack/oauth/begin?ticket=abc",
    );
    expect(parseSafePersonalSlackAuthorizeUrl("http://example.com/begin?ticket=abc")).toBeNull();
    expect(
      parseSafePersonalSlackAuthorizeUrl("https://user:pass@example.com/begin?ticket=abc"),
    ).toBeNull();
    expect(parseSafePersonalSlackAuthorizeUrl("javascript:alert(1)")).toBeNull();
  });

  it("derives scope capabilities, reconnect need, and routine toggles", () => {
    const legacy = {
      connected: true,
      slackTeamId: "T01",
      slackUserId: "U01",
      scopes: ["im:read", "im:history"],
      routineBotIds: ["bot-1"],
    };
    expect(needsPersonalSlackScopeReconnect(legacy)).toBe(true);
    expect(needsPersonalSlackScopeReconnect({ ...legacy, scopes: [] })).toBe(true);
    expect(hasPersonalSlackSearchScope(legacy)).toBe(false);
    expect(hasPersonalSlackSendScope(legacy)).toBe(false);
    expect(isPersonalSlackRoutineEnabled(legacy, "bot-1")).toBe(true);
    expect(isPersonalSlackRoutineEnabled(legacy, "bot-2")).toBe(false);

    const full = {
      connected: true,
      slackTeamId: "T01",
      slackUserId: "U01",
      scopes: [
        "im:read",
        "im:history",
        "mpim:read",
        "mpim:history",
        "channels:read",
        "channels:history",
        "groups:read",
        "groups:history",
        "search:read",
        "chat:write",
      ],
      routineBotIds: [],
    };
    expect(needsPersonalSlackScopeReconnect(full)).toBe(false);
    expect(hasPersonalSlackSearchScope(full)).toBe(true);
    expect(hasPersonalSlackSendScope(full)).toBe(true);
    expect(withPersonalSlackRoutineBotIds(full, ["bot-a"])?.routineBotIds).toEqual(["bot-a"]);
  });

  it("filters and sorts only personal bots", () => {
    const bots = [
      { id: BotId.make("b1"), name: "Zeta", kind: "personal" },
      { id: BotId.make("b2"), name: "Alpha Team", kind: "team" },
      { id: BotId.make("b3"), name: "Inbox Triage", kind: "personal" },
    ] as unknown as ReadonlyArray<Bot>;
    expect(eligiblePersonalSlackBots(bots).map((bot) => bot.name)).toEqual([
      "Inbox Triage",
      "Zeta",
    ]);
  });
});
