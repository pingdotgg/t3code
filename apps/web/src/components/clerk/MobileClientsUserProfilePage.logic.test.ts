import { describe, expect, it } from "vite-plus/test";

import { mobileClientUpdatedAtLabel } from "./MobileClientsUserProfilePage.logic";

describe("mobileClientUpdatedAtLabel", () => {
  it("formats the date in the given formatting locale", () => {
    const updatedAt = "2026-11-03T15:05:00Z";
    const label = (locale: string) =>
      `Updated ${new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(updatedAt))}`;

    expect(mobileClientUpdatedAtLabel(updatedAt, "de")).toBe(label("de"));
    expect(mobileClientUpdatedAtLabel(updatedAt, "ja")).toBe(label("ja"));
  });
});
