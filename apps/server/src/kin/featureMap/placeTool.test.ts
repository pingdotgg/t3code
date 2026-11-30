import { describe, expect, it } from "@effect/vitest";
import { findPlaces } from "./placeTool.ts";

describe("kin_place", () => {
  it("connect a mailbox finds connection-add", () => {
    const { matches } = findPlaces("connect a mailbox", "owner");
    expect(matches.length).toBeLessThanOrEqual(3);
    expect(matches).toContainEqual({
      id: "connection-add",
      name: "Add a connection",
      say: "Settings › Connections › Add connection",
      reach: "yes",
    });
  });

  it("remove a section finds sections-settings", () => {
    expect(findPlaces("remove a section", "owner").matches[0]).toMatchObject({
      id: "sections-settings",
      say: "Settings › Sections",
      reach: "yes",
    });
  });

  it("set the country finds company", () => {
    expect(findPlaces("set the country", "co_owner").matches[0]).toMatchObject({
      id: "company",
      say: "Settings › Company details",
      reach: "yes",
    });
  });

  it.each([
    ["hand a task back", "task-hand-back"],
    ["watched numbers", "watched-numbers"],
  ])("does not point to a place the owner cannot reach (%s)", (about, id) => {
    expect(findPlaces(about, "owner").matches.map((match) => match.id)).not.toContain(id);
  });

  it.each([
    "flurble zazzle",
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
