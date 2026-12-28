import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type TeamRelayBot } from "@t3tools/contracts/teamRelay";
import { describe, expect, it } from "vite-plus/test";

import { makeTestLocalBot } from "../sidebar/sidebarTestFixtures";
import {
  BOT_HANDOFF_MAX_TEXT_LENGTH,
  buildBotTargets,
  duplicateBotNames,
  formatBotHandoff,
  handoffIneligible,
  planHandoff,
  type BotHandoff,
  type RelayBotGroup,
} from "./sendToBot.logic";

const HOME = EnvironmentId.make("env-home");
const LAPTOP = EnvironmentId.make("env-laptop");

const relayBot = (overrides: Partial<TeamRelayBot> & Pick<TeamRelayBot, "pubkey" | "name">) =>
  ({
    id: `relay-${overrides.pubkey}`,
    kind: "team",
    ownerId: "person-other",
    host: "hostpubkey0123456789",
    registeredAt: "2026-12-01T00:00:00.000Z",
    approvedAt: "2026-12-01T00:00:00.000Z",
    approvedBy: "admin",
    disabledAt: null,
    disabledBy: null,
    ...overrides,
  }) satisfies TeamRelayBot;

const relayGroup = (bots: ReadonlyArray<TeamRelayBot>, canMessage = true): RelayBotGroup => ({
  environmentId: HOME,
  canMessage,
  myPersonId: "person-me",
  bots,
  ownerName: (id) => (id === "person-other" ? "Pat" : null),
});

const handoff: BotHandoff = {
  source: {
    area: "Work",
    module: "Tickets",
    itemRef: "#4242",
    title: "Fixture: printer jams on tray 2",
    section: "Comment by Fixture Person",
    links: [{ label: "TruSphere", url: "https://trusphere.example.test/tickets/4242" }],
  },
  selectedText: "  Line one with ``` a fence\n\tindented line two  \n",
};

describe("buildBotTargets", () => {
  it("keeps same-named bots apart by stable id and tells them apart by server or host", () => {
    const targets = buildBotTargets(
      [
        {
          environmentId: HOME,
          label: "Home Mac",
          canMessage: true,
          bots: [makeTestLocalBot(1, "Scout")],
        },
        {
          environmentId: LAPTOP,
          label: "Laptop",
          canMessage: true,
          bots: [makeTestLocalBot(1, "Scout")],
        },
      ],
      relayGroup([relayBot({ pubkey: "pk-scout", name: "Scout" })]),
    );
    expect(targets.map((target) => target.id)).toEqual([
      "local:env-home:bot-1",
      "local:env-laptop:bot-1",
      "relay:env-home:pk-scout",
    ]);
    expect(targets.map((target) => target.detail)).toEqual([
      { server: "Home Mac" },
      { server: "Laptop" },
      { owner: "Pat", mine: false, host: "hostpubk" },
    ]);
    expect(duplicateBotNames(targets)).toEqual(new Set(["scout"]));
  });

  it("says why each ineligible entry can't take a handoff and lists sendable ones first", () => {
    const disabledLocal = { ...makeTestLocalBot(2, "Atlas"), enabled: false };
    const targets = buildBotTargets(
      [{ environmentId: HOME, label: "Home", canMessage: true, bots: [disabledLocal] }],
      relayGroup([
        relayBot({ pubkey: "pk-off", name: "Off", disabledAt: "2026-12-02T00:00:00.000Z" }),
        relayBot({ pubkey: "pk-new", name: "New", approvedAt: null }),
        relayBot({ pubkey: "pk-theirs", name: "Theirs", kind: "personal" }),
        relayBot({ pubkey: "pk-mine", name: "Mine", kind: "personal", ownerId: "person-me" }),
        relayBot({ pubkey: "pk-live", name: "Zed" }),
      ]),
    );
    expect(targets.map((target) => [target.name, target.ineligible])).toEqual([
      ["Atlas", "bot-disabled"],
      ["Mine", "relay-personal-elsewhere"],
      ["New", "relay-bot-pending"],
      ["Off", "relay-bot-disabled"],
      ["Theirs", "relay-personal-not-yours"],
      ["Zed", "relay-new-conversation"],
    ]);
  });

  it("refuses everything the caller may not message", () => {
    const targets = buildBotTargets(
      [
        {
          environmentId: HOME,
          label: "Home",
          canMessage: false,
          bots: [makeTestLocalBot(1, "Scout")],
        },
      ],
      relayGroup([relayBot({ pubkey: "pk-live", name: "Live" })], false),
    );
    expect(targets.map((target) => target.ineligible)).toEqual([
      "relay-no-permission",
      "no-permission",
    ]);
  });

  it("does not offer my own bot twice when the relay lists it too", () => {
    const local = makeTestLocalBot(7, "Helper");
    const targets = buildBotTargets(
      [{ environmentId: HOME, label: "Home", canMessage: true, bots: [local] }],
      relayGroup([
        relayBot({ pubkey: "pk-helper", name: "Helper", id: local.id, ownerId: "person-me" }),
        relayBot({ pubkey: "pk-other-helper", name: "Helper", id: local.id }),
      ]),
    );
    expect(targets.map((target) => target.id)).toEqual([
      "local:env-home:bot-7",
      "relay:env-home:pk-other-helper",
    ]);
  });
});

describe("formatBotHandoff", () => {
  it("carries the selection verbatim, fenced so it can't be cut short, with its source", () => {
    const result = formatBotHandoff(handoff, "  Draft a reply  ");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.text).toContain(`\n\`\`\`\`text\n${handoff.selectedText}\n\`\`\`\``);
    expect(result.text.startsWith("Draft a reply\n")).toBe(true);
    expect(result.text).toContain("Work · Tickets #4242: Fixture: printer jams on tray 2");
    expect(result.text).toContain("Section: Comment by Fixture Person");
    expect(result.text).toContain("TruSphere: https://trusphere.example.test/tickets/4242");
    expect(result.text).toContain("You may not have access to this source");
  });

  it("refuses empty text", () => {
    expect(formatBotHandoff({ ...handoff, selectedText: " \n " }, "")).toEqual({
      ok: false,
      reason: "empty",
    });
  });

  it("cuts overlong text to the cap and says so in the message", () => {
    const body = `${"x".repeat(BOT_HANDOFF_MAX_TEXT_LENGTH)}TAIL`;
    const long = formatBotHandoff({ ...handoff, selectedText: body }, "Summarize");
    expect(long.ok).toBe(true);
    if (!long.ok) return;
    expect(long.text.length).toBeLessThanOrEqual(BOT_HANDOFF_MAX_TEXT_LENGTH);
    expect(long.text).not.toContain("TAIL");
    expect(long.truncated).toMatchObject({ total: body.length });
    expect(long.truncated!.shown).toBeLessThan(body.length);
    expect(long.text).toContain(
      `[Cut to fit: the first ${long.truncated!.shown} of ${body.length} characters are above.`,
    );
    expect(long.text.startsWith("Summarize\n")).toBe(true);
    expect(formatBotHandoff(handoff, "").ok && formatBotHandoff(handoff, "")).toMatchObject({
      truncated: null,
    });
  });

  it("refuses only when the person's own note leaves no room for the text", () => {
    const result = formatBotHandoff(handoff, "n".repeat(BOT_HANDOFF_MAX_TEXT_LENGTH));
    expect(result.ok ? null : result.reason).toBe("too-long");
  });

  it("adds a whole item's internal notes only when asked", () => {
    const item: BotHandoff = {
      ...handoff,
      selectedText: null,
      itemText: "Public part",
      internalText: "Internal notes (staff only):\nSecret",
    };
    const without = formatBotHandoff(item, "");
    const withNotes = formatBotHandoff(item, "", { includeInternal: true });
    expect(without.ok && without.text).not.toContain("Secret");
    expect(withNotes.ok && withNotes.text).toContain(
      "Public part\n\nInternal notes (staff only):\nSecret",
    );
  });

  it("hands off a whole item from its text when nothing is selected", () => {
    const result = formatBotHandoff({ ...handoff, selectedText: null, itemText: "Whole item" }, "");
    expect(result.ok && result.text).toContain("The item (verbatim):\n```text\nWhole item\n```");
  });
});

describe("handoffIneligible", () => {
  const targets = buildBotTargets(
    [
      {
        environmentId: HOME,
        label: "Home",
        canMessage: true,
        bots: [makeTestLocalBot(1, "Mine"), { ...makeTestLocalBot(2, "Shared"), kind: "team" }],
      },
    ],
    null,
  );
  const byName = (name: string) => targets.find((target) => target.name === name)!;

  it("keeps text from internal notes away from team bots and allows the person's own bots", () => {
    const internal: BotHandoff = { ...handoff, internal: true };
    expect(handoffIneligible(byName("Mine"), internal)).toBeNull();
    expect(handoffIneligible(byName("Shared"), internal)).toBe("internal-not-own-bot");
    expect(handoffIneligible(byName("Shared"), handoff)).toBeNull();
  });

  it("keeps a target's own reason first", () => {
    const off = { ...byName("Shared"), ineligible: "bot-disabled" as const };
    expect(handoffIneligible(off, { ...handoff, internal: true })).toBe("bot-disabled");
  });
});

describe("planHandoff", () => {
  it("never shortens or replaces an existing draft", () => {
    expect(planHandoff("my draft", "HANDOFF", "keep-separate")).toEqual({
      send: "HANDOFF",
      draft: "my draft",
    });
    expect(planHandoff("my draft\n", "HANDOFF", "send-draft-first")).toEqual({
      send: "my draft\n\nHANDOFF",
      draft: "my draft\n",
    });
    expect(planHandoff("my draft", "HANDOFF", "add-to-draft")).toEqual({
      send: null,
      draft: "my draft\n\nHANDOFF",
    });
    expect(planHandoff("", "HANDOFF", "add-to-draft")).toEqual({ send: null, draft: "HANDOFF" });
  });
});
