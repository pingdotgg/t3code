import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../../state/preferences", () => ({ mobilePreferencesAtom: {} }));

import {
  authorShelfKey,
  isOthersOpenThread,
  parseTeamMemberNames,
  resolveTeamPeople,
  threadAuthorShelf,
  TOGETHER_AUTHOR_SHELF,
} from "./messageAuthors";

describe("team people", () => {
  it("reads names once each, this device's own first", () => {
    expect(parseTeamMemberNames(" Nils, ,nils,Ann]a ")).toEqual(["Nils", "Anna"]);
    expect(
      resolveTeamPeople({ messageAuthorName: "Gerrit", teamMemberNames: ["gerrit", "Nils"] }),
    ).toEqual(["Gerrit", "Nils"]);
  });

  it("puts a thread on its only team author's shelf, or the shared one", () => {
    const team = ["Gerrit", "Nils"];
    expect(threadAuthorShelf(undefined, team)).toBeNull();
    expect(threadAuthorShelf([], team)).toBeNull();
    expect(threadAuthorShelf(["Anna"], team)).toBeNull();
    expect(threadAuthorShelf(["nils", "Anna"], team)).toBe(authorShelfKey("Nils"));
    expect(threadAuthorShelf(["Gerrit", "NILS"], team)).toBe(TOGETHER_AUTHOR_SHELF);
  });
});

describe("others' open threads", () => {
  const open = (messageAuthors?: string[]) => ({ messageAuthors, settledOverride: null });

  it("holds a thread only others wrote in, until it is settled", () => {
    expect(isOthersOpenThread(open(["Gerrit"]), "Nils")).toBe(true);
    expect(
      isOthersOpenThread({ messageAuthors: ["Gerrit"], settledOverride: "settled" }, "Nils"),
    ).toBe(false);
  });

  it("lets the viewer's own, shared and unsigned threads count as seen", () => {
    expect(isOthersOpenThread(open(["nils"]), "Nils")).toBe(false);
    expect(isOthersOpenThread(open(["Gerrit", "Nils"]), "Nils")).toBe(false);
    expect(isOthersOpenThread(open([]), "Nils")).toBe(false);
    expect(isOthersOpenThread(open(undefined), "Nils")).toBe(false);
    expect(isOthersOpenThread(open(["Gerrit"]), undefined)).toBe(false);
  });
});
