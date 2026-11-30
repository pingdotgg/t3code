import { describe, expect, it } from "@effect/vitest";
import { findPlaces } from "./placeTool.ts";

describe("kin_place", () => {
  const settingsGear = "On the phone, Settings is the gear on Chats.";
  const ownerOrCoOwner = "The owner or a co-owner does this.";

  it.each([
    "connect a mailbox",
    "connect my email",
    "connect gmail",
    "connect outlook",
    "connect mail",
  ])("points to personal then company mail, not a social account (%s)", (about) => {
    const { matches } = findPlaces(about, "owner");
    expect(matches.map(({ id, say, phone }) => [id, say, phone])).toEqual([
      ["own-mailbox", "Settings › Connections › Your mailboxes", settingsGear],
      ["connection-add", "Settings › Connections › Mail and calendar › Add account", settingsGear],
    ]);
  });

  it.each(["owner", "co_owner"] as const)("add a person points %s to Team first", (role) => {
    expect(findPlaces("add a person", role).matches[0]).toMatchObject({
      id: "invite",
      say: "Settings › Team › Add teammate",
      reach: "yes",
      phone: settingsGear,
    });
  });

  it.each(["owner", "co_owner", "lead", "member"] as const)(
    "invite someone points %s to Team, not the recipient's link",
    (role) => {
      const { matches } = findPlaces("invite someone", role);
      const mayInvite = role === "owner" || role === "co_owner";
      expect(matches[0]).toMatchObject({
        id: "invite",
        say: "Settings › Team › Add teammate",
        reach: mayInvite ? "yes" : "owner",
        ...(mayInvite ? {} : { note: ownerOrCoOwner }),
      });
      expect(matches.map(({ id }) => id)).not.toContain("join");
    },
  );

  it.each([
    ["make a new agent", "agent-create", "New › New agent"],
    ["get rid of the Sales section", "sections-settings", "Settings › Sections"],
    ["change my name", "profile", "Settings › Profile"],
    [
      "turn on github reviews",
      "github-review-settings",
      "Settings › Connections › GitHub › Repos Kin watches",
    ],
    ["remove a section", "sections-settings", "Settings › Sections"],
    ["rename a section", "sections-settings", "Settings › Sections"],
    ["turn off the Money section", "sections-settings", "Settings › Sections"],
    ["set the country", "company", "Settings › Company details"],
    ["change the country", "company", "Settings › Company details"],
    [
      "connect stripe",
      "connection-service-add",
      "Settings › Connections › Other services › Add service",
    ],
    ["add bills", "bills-add", "Money › Add › Bills"],
    [
      "change who can see a list",
      "list-settings",
      "Docs › a list › List settings › The team works on this list",
    ],
    [
      "turn a check-in off",
      "check-ins",
      "Settings › Check-ins. Use the check-in's Turn off switch.",
    ],
    [
      "pause the afternoon check-in",
      "check-ins",
      "Settings › Check-ins. Use the check-in's Turn off switch.",
    ],
    [
      "change the check-in",
      "check-ins",
      "Settings › Check-ins. Open the check-in to edit it; its switch is Turn off.",
    ],
    ["add a check-in", "check-ins", "Settings › Check-ins › Add check-in"],
    ["create a check-in", "check-ins", "Settings › Check-ins › Add check-in"],
    ["set the daily limit", "daily-limit", "Settings › Company details › Daily limit"],
  ])("points %s to the actual control", (about, id, say) => {
    const { matches, note } = findPlaces(about, "owner");
    const first = matches[0];
    expect(note).toBe(
      "Candidates from Kin's map. Use one only when its name is what the person asked for; otherwise say you don't know where that is in Kin.",
    );
    expect(first).toMatchObject({ id, say, reach: "yes" });
    expect(first?.phone).toBe(say.startsWith("Settings") ? settingsGear : undefined);
  });

  it("does not offer Briefs as another place to pause a check-in", () => {
    expect(
      findPlaces("pause the afternoon check-in", "member").matches.map(({ id }) => id),
    ).toEqual(["check-ins"]);
  });

  it("gives the owner the company mailbox entry when the ask is explicitly about the company", () => {
    expect(findPlaces("connect our company mailbox", "owner").matches.map(({ id }) => id)).toEqual([
      "connection-add",
    ]);
  });

  it("names only the owner for an owner-only setting", () => {
    expect(findPlaces("standing rules", "co_owner").matches[0]).toMatchObject({
      id: "standing-rules",
      say: "Settings › Standing rules",
      reach: "owner",
      note: "The owner does this.",
    });
  });

  it.each([
    ["hand a task back", "task-hand-back"],
    ["watched numbers", "watched-numbers"],
  ])("does not point to a place the owner cannot reach (%s)", (about, id) => {
    expect(findPlaces(about, "owner").matches.map((match) => match.id)).not.toContain(id);
  });

  it("does not speak generic paths as directions", () => {
    expect(findPlaces("where are my chats?", "owner").matches.map(({ say }) => say)).not.toContain(
      "Chats",
    );
    expect(findPlaces("GitHub linked issues", "owner").matches.map(({ say }) => say)).not.toContain(
      "a chat",
    );
  });

  it.each([
    "flurble zazzle",
    "change my password",
    "delete the company",
    "delete an agent",
    "teleport to mars",
    "dismiss a card",
    "Where is Dismiss",
    "where can I find it?",

    "Where is Dismiss on the duplicate card?",
    "Cancel the pending email card",
    "Where is the Confirm button?",
    "How do I approve this card?",
  ])("does not guess a path (%s)", (about) => {
    expect(findPlaces(about, "owner")).toEqual({
      matches: [],
      note: "Kin's map has no place for that. If it is a button on a card, that card's own buttons do it. Don't guess a path.",
    });
  });
});
