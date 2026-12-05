import { describe, expect, it } from "vite-plus/test";

import { mobileClientUpdatedAtLabel } from "./MobileClientsUserProfilePage.logic";

describe("mobileClientUpdatedAtLabel", () => {
  it("formats the date in the given formatting locale", () => {
    const updatedAt = "2026-11-03T15:05:00Z";
    const label = (locale: string) =>
      `Updated ${new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(updatedAt))}`;

    expect(mobileClientUpdatedAtLabel(updatedAt, "de", "locale")).toBe(label("de"));
    expect(mobileClientUpdatedAtLabel(updatedAt, "ja", "locale")).toBe(label("ja"));
  });

  it("follows the Time format setting", () => {
    const afternoon = new Date(2026, 10, 3, 15, 5).toISOString();
    expect(mobileClientUpdatedAtLabel(afternoon, "en-US", "24-hour")).toContain("15:05");
    expect(mobileClientUpdatedAtLabel(afternoon, "de", "12-hour")).toMatch(/3:05\s?PM/);
  });
});
