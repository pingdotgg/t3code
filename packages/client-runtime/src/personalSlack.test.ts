import { BotId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { Bot } from "@t3tools/contracts/bots";
import type { TeamRelayStatus } from "@t3tools/contracts/teamRelay";
import { describe, expect, it } from "@effect/vitest";

import {
  PERSONAL_SLACK_REQUIRED_SCOPES,
  createPersonalSlackPromptDismissal,
  eligiblePersonalSlackBots,
  hasPersonalSlackSearchScope,
  hasPersonalSlackSendScope,
  isPersonalSlackRoutineEnabled,
  needsPersonalSlackScopeReconnect,
  parseSafePersonalSlackAuthorizeUrl,
  personalSlackPrompt,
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

    const missingUsersRead = {
      connected: true,
      slackTeamId: "T01",
      slackUserId: "U01",
      scopes: PERSONAL_SLACK_REQUIRED_SCOPES.filter((scope) => scope !== "users:read"),
      routineBotIds: [],
    };
    expect(needsPersonalSlackScopeReconnect(missingUsersRead)).toBe(true);

    const full = {
      connected: true,
      slackTeamId: "T01",
      slackUserId: "U01",
      scopes: [...PERSONAL_SLACK_REQUIRED_SCOPES, "files:read", "im:write"],
      routineBotIds: [],
    };
    expect(needsPersonalSlackScopeReconnect(full)).toBe(false);
    expect(hasPersonalSlackSearchScope(full)).toBe(true);
    expect(hasPersonalSlackSendScope(full)).toBe(true);
    expect(withPersonalSlackRoutineBotIds(full, ["bot-a"])?.routineBotIds).toEqual(["bot-a"]);
  });

  it("prompts to connect or reconnect only when Ping/TruSphere is bound and Slack status is known", () => {
    const environmentId = EnvironmentId.make("env-1");
    const boundRelay = {
      state: "connected",
      identity: { personId: "person-1", email: "alice@example.com" },
      truSphereBinding: { state: "bound" },
    } as unknown as TeamRelayStatus;
    const unboundRelay = {
      state: "unbound",
    } as unknown as TeamRelayStatus;

    const disconnected = { connected: false, slackTeamId: null, slackUserId: null };

    expect(
      personalSlackPrompt({
        environmentId,
        allowed: true,
        relayStatus: unboundRelay,
        slackStatus: disconnected,
      }),
    ).toEqual({ kind: "hidden" });

    expect(
      personalSlackPrompt({
        environmentId,
        allowed: false,
        relayStatus: boundRelay,
        slackStatus: disconnected,
      }),
    ).toEqual({ kind: "hidden" });

    expect(
      personalSlackPrompt({
        environmentId,
        allowed: true,
        relayStatus: boundRelay,
        slackStatus: null,
      }),
    ).toEqual({ kind: "hidden" });

    expect(
      personalSlackPrompt({
        environmentId,
        allowed: true,
        relayStatus: boundRelay,
        slackStatus: disconnected,
      }),
    ).toEqual({ kind: "connect", environmentId });

    expect(
      personalSlackPrompt({
        environmentId,
        allowed: true,
        relayStatus: boundRelay,
        slackStatus: {
          connected: true,
          slackTeamId: "T01",
          slackUserId: "U01",
          scopes: ["im:read", "im:history"],
        },
      }),
    ).toEqual({ kind: "reconnect", environmentId });

    expect(
      personalSlackPrompt({
        environmentId,
        allowed: true,
        relayStatus: boundRelay,
        slackStatus: {
          connected: true,
          slackTeamId: "T01",
          slackUserId: "U01",
          scopes: [...PERSONAL_SLACK_REQUIRED_SCOPES, "files:read"],
        },
      }),
    ).toEqual({ kind: "hidden" });
  });

  it("tracks session dismissal and clears once connected", () => {
    const backing = new Map<string, string>();
    const store = createPersonalSlackPromptDismissal(() => ({
      getItem: (key) => backing.get(key) ?? null,
      setItem: (key, value) => backing.set(key, value),
      removeItem: (key) => {
        backing.delete(key);
      },
    }));
    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });
    expect(store.get()).toBe(false);
    store.dismiss();
    expect(store.get()).toBe(true);
    expect(notifications).toBe(1);
    store.clear();
    expect(store.get()).toBe(false);
    expect(notifications).toBe(2);
    unsubscribe();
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
