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
      [
        "connection-add",
        "Settings › Connections › Company mail and calendar › Add company account",
        settingsGear,
      ],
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
    ["add bills", "bills-add", "Money › Add › Scan bills"],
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
      "Candidates from Kin's map. Use one only when its name is what the person asked for. If none is, say you don't know where that is in Kin and do not name these.",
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
    expect(findPlaces("pair my phone", "owner").matches[0]).toMatchObject({
      id: "owner-linked-devices",
      reach: "yes",
    });
    expect(findPlaces("pair my phone", "co_owner").matches.map(({ id }) => id)).not.toContain(
      "owner-linked-devices",
    );
  });

  it("gives a co-owner what the owner level reaches", () => {
    expect(findPlaces("standing rules", "co_owner").matches[0]).toMatchObject({
      id: "standing-rules",
      say: "Settings › Standing rules",
      reach: "yes",
    });
    expect(findPlaces("export my data", "co_owner").matches[0]).toMatchObject({
      id: "company-export",
      reach: "yes",
    });
    expect(findPlaces("export my data", "member").matches[0]).toMatchObject({
      id: "company-export",
      reach: "owner",
      note: "The owner or a co-owner does this.",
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

  const noPlace = {
    matches: [],
    note: "Kin's map has no place for that. A Confirm card has its own Cancel; a card that asks someone has its own Dismiss. For anything else, say you don't know where it is in Kin; don't guess a path.",
  };

  const cardButton = {
    matches: [],
    note: "Kin's map has no place for that. If it is a button on a card, that card's own buttons do it. Don't guess a path.",
  };

  describe.each(["owner", "member"] as const)("as %s", (role) => {
    const owner = role === "owner";
    const pair = owner
      ? "Settings › Sharing & access"
      : "Settings › Profile › Your devices › Link a device";
    const remove = owner ? pair : "Settings › Profile › Your devices";
    const devices = owner ? "owner-linked-devices" : "linked-devices";

    it.each([
      ["remove a teammate", "team", "Settings › Team", owner ? "yes" : "owner"],
      ["take someone off the team", "team", "Settings › Team", owner ? "yes" : "owner"],
      ["delete a teammate", "team", "Settings › Team", owner ? "yes" : "owner"],
      ["pair my phone", devices, pair, "yes"],
      ["link my phone", devices, pair, "yes"],
      ["add a device", devices, pair, "yes"],
      ["remove a device", devices, remove, "yes"],
      [
        "export my data",
        "company-export",
        "Settings › Company details › Download everything",
        owner ? "yes" : "owner",
      ],
      [
        "download everything",
        "company-export",
        "Settings › Company details › Download everything",
        owner ? "yes" : "owner",
      ],
      [
        "back up our data",
        "company-export",
        "Settings › Company details › Download everything",
        owner ? "yes" : "owner",
      ],
      ["remove a coding agent key", "coding-agent-keys", "Profile › Coding agent keys", "yes"],
      [
        "remove a teammate's coding agent key",
        "teammate-coding-agent-keys",
        "Profile › Coding agent keys",
        owner ? "yes" : "owner",
      ],
    ])("finds the right action and object for %s, with no extra rows", (ask, id, say, reach) => {
      const { matches } = findPlaces(ask, role);
      expect(matches.map(({ id, say, reach }) => [id, say, reach])).toEqual([[id, say, reach]]);
      if (id === "company-export" && !owner)
        expect(matches[0]?.note).toBe("The owner or a co-owner does this.");
      if (id === "owner-linked-devices") expect(matches[0]?.phone).toBeUndefined();
      if (id === "linked-devices")
        expect(matches[0]?.phone).toBe(
          ask === "remove a device"
            ? "On the phone: Settings › This phone › Your devices."
            : "On the phone: Settings › This phone › Your devices › Link a device.",
        );
    });

    it.each([
      "how do I stop kin emailing me",
      "remove a teammate from the billing list",
      "remove a teammate and export my data",
      "change my password",
      "delete the company",
      "delete an agent",
    ])("does not offer an unrelated route for %s", (ask) => {
      expect(findPlaces(ask, role)).toEqual(noPlace);
    });
  });

  it.each(["flurble zazzle", "teleport to mars", "where can I find it?"])(
    "does not guess a path (%s)",
    (about) => {
      expect(findPlaces(about, "owner")).toEqual(noPlace);
    },
  );

  it.each([
    "dismiss a card",
    "Where is Dismiss",
    "Where is Dismiss on the duplicate card?",
    "Cancel the pending email card",
    "Where is the Confirm button?",
    "How do I approve this card?",
  ])("keeps the card-button guidance (%s)", (about) => {
    expect(findPlaces(about, "owner")).toEqual(cardButton);
  });
});
