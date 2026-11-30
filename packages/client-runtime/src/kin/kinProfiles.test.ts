import { describe, expect, it } from "@effect/vitest";
import { KinChatError, KinPersonId } from "@t3tools/contracts";

import {
  KIN_GITHUB_LOGIN,
  kinAnswersRing,
  kinGithubLoginFailure,
  kinGithubLoginInput,
  kinHoursLine,
  kinParseRoleTags,
  kinProfileChanges,
  kinProfileDraft,
  kinProfileShowsTasks,
  kinQuietLine,
  kinQuietSource,
  kinTimeZoneChoices,
} from "./kinProfiles.ts";

const profile = {
  personId: KinPersonId.make("asha"),
  displayName: "Asha",
  handle: "asha",
  pictureId: null,
  roleTags: ["tech"],
  skills: "SwiftUI",
  timeZone: "Asia/Kolkata",
  workHours: { days: [1, 2, 3, 4, 5], start: "10:00", end: "19:00" },
};

describe("kinProfiles", () => {
  it("turns what someone typed into role tags the host accepts", () => {
    expect(kinParseRoleTags(" Tech, iOS / Sales,tech ,, Front End ")).toEqual([
      "tech",
      "ios",
      "sales",
      "front-end",
    ]);
    expect(kinParseRoleTags("a,b,c,d,e,f,g")).toHaveLength(6);
  });

  it("reads hours as a run of days or a list", () => {
    expect(kinHoursLine(profile.workHours, "en-US")).toBe("Mon–Fri 10:00 AM – 7:00 PM");
    expect(kinHoursLine({ days: [1, 3], start: "09:00", end: "13:00" }, "en-GB")).toBe(
      "Mon, Wed 09:00 – 13:00",
    );
    expect(kinHoursLine(null)).toBeNull();
  });

  it("sends only what changed, and refuses what the host would", () => {
    const draft = kinProfileDraft(profile);
    expect(kinProfileChanges(profile, draft)).toEqual({ ok: true, changes: {} });
    expect(kinProfileChanges(profile, { ...draft, tags: "tech, design", days: [] })).toEqual({
      ok: true,
      changes: { roleTags: ["tech", "design"], workHours: null },
    });
    expect(kinProfileChanges(profile, { ...draft, talkStyle: " Short. " })).toEqual({
      ok: true,
      changes: { talkStyle: "Short." },
    });
    expect(kinProfileChanges(profile, { ...draft, displayName: " " }).ok).toBe(false);
    expect(kinProfileChanges(profile, { ...draft, start: "9am" }).ok).toBe(false);
    // Quiet hours and the switch go only from their own form, and only when they change.
    const company = { companyQuiet: { from: "21:00", to: "08:00" }, isOwner: false };
    const own = kinProfileDraft(profile, company);
    expect([own.quietFrom, own.quietTo, own.holdOutside]).toEqual(["21:00", "08:00", true]);
    // Settings › Notifications says whose quiet hours apply, and the answers switch is on unset.
    expect(kinQuietSource(profile, company, "en-US")).toBe(
      "The company's quiet hours, 9:00 PM to 8:00 AM",
    );
    const set = { ...profile, quietHours: { from: "23:00", to: "06:30" } };
    expect(kinQuietSource(set, company, "en-US")).toBe("Your quiet hours, 11:00 PM to 6:30 AM");
    // A profile's row says whose the hours are only when they are the company's.
    expect(kinQuietLine(profile, company, "en-GB")).toMatch(/^The company's, 21:00 – 08:00/);
    expect(kinQuietLine(set, company, "en-GB")).toMatch(/^23:00 – 06:30/);
    expect([kinAnswersRing(profile), kinAnswersRing({ ...profile, answersRing: false })]).toEqual([
      true,
      false,
    ]);
    const mine = { ...company, mine: true };
    expect(kinProfileChanges(profile, own, mine)).toEqual({ ok: true, changes: {} });
    expect(
      kinProfileChanges(profile, { ...own, quietTo: "07:00", holdOutside: false }, mine),
    ).toEqual({
      ok: true,
      changes: { quietHours: { from: "21:00", to: "07:00" }, holdOutsideHours: false },
    });
    expect(
      kinProfileChanges(profile, { ...own, holdOutside: false }, { ...company, mine: false }),
    ).toEqual({ ok: true, changes: {} });
    expect(kinProfileChanges(profile, { ...own, quietFrom: "10pm" }, mine).ok).toBe(false);
    // The owner's switch starts off.
    expect(kinProfileDraft(profile, { isOwner: true }).holdOutside).toBe(false);
    // Hours and a zone nobody set stay unset through a save that only moved quiet hours.
    const unset = { ...profile, timeZone: null, workHours: null };
    const blank = kinProfileDraft(unset, company);
    expect(
      kinProfileChanges(unset, { ...blank, quietFrom: "00:00", quietTo: "01:00" }, mine),
    ).toEqual({ ok: true, changes: { quietHours: { from: "00:00", to: "01:00" } } });
    expect(kinProfileChanges(unset, { ...blank, days: [1, 2, 3, 4, 5] }, mine)).toEqual({
      ok: true,
      changes: { workHours: { days: [1, 2, 3, 4, 5], start: "09:00", end: "18:00" } },
    });
    expect(
      kinProfileChanges(unset, { ...blank, days: [6], timeZone: "Pacific/Auckland" }, mine),
    ).toEqual({
      ok: true,
      changes: {
        timeZone: "Pacific/Auckland",
        workHours: { days: [6], start: "09:00", end: "18:00" },
      },
    });
  });

  it("lists a person's tasks once: not on your own, not over a screen that lists them", () => {
    expect(kinProfileShowsTasks({ mine: false, overTheirTasks: false })).toBe(true);
    expect(kinProfileShowsTasks({ mine: true, overTheirTasks: false })).toBe(false);
    expect(kinProfileShowsTasks({ mine: false, overTheirTasks: true })).toBe(false);
  });
});

describe("a GitHub username", () => {
  it("takes what GitHub allows, drops a leading @, and reads an empty field as clearing it", () => {
    for (const [typed, login] of [
      [" meera-dev ", "meera-dev"],
      ["@Zoya7", "Zoya7"],
      ["a", "a"],
      ["a".repeat(39), "a".repeat(39)],
      ["", null],
      ["  ", null],
    ] as const)
      expect(kinGithubLoginInput(typed)).toEqual({ ok: true, login });
    for (const typed of ["-dev", "dev-", "de--v", "dev arjun", "a".repeat(40), "dev_arjun", "@"])
      expect(kinGithubLoginInput(typed)).toEqual({ ok: false, problem: KIN_GITHUB_LOGIN.invalid });
  });

  it("says a refusal is someone else's username and anything unanswered is a failed save", () => {
    const refused = new KinChatError({
      reason: "not_allowed",
      message: "That GitHub login is already linked to someone.",
    });
    expect(kinGithubLoginFailure(refused)).toBe(KIN_GITHUB_LOGIN.taken);
    expect(kinGithubLoginFailure(new Error("socket closed"))).toBe(
      `${KIN_GITHUB_LOGIN.failed} Check your connection to the server and try again.`,
    );
  });
});

describe("kinTimeZoneChoices", () => {
  it("finds a zone by the words people type, and keeps the one held", () => {
    expect(kinTimeZoneChoices("Asia/Kolkata", "new york")).toContain("America/New_York");
    expect(kinTimeZoneChoices("Invented/Zone", "invented")).toEqual(["Invented/Zone"]);
    expect(kinTimeZoneChoices("Asia/Kolkata", "").length).toBeLessThanOrEqual(40);
  });
});
