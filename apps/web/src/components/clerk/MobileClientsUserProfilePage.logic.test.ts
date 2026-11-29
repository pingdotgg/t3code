import { describe, expect, it, vi } from "vite-plus/test";

import { mobileClientUpdatedAtLabel } from "./MobileClientsUserProfilePage.logic";

const formattingLocale = vi.hoisted(() => ({ current: undefined as string | undefined }));
vi.mock("~/i18n/runtime", () => ({ getFormattingLocale: () => formattingLocale.current }));

describe("mobileClientUpdatedAtLabel", () => {
  it("formats the date in the app's formatting locale, read when called", () => {
    const updatedAt = "2026-11-03T15:05:00Z";
    const options = { dateStyle: "medium", timeStyle: "short" } as const;
    const label = (locale: string) =>
      `Updated ${new Intl.DateTimeFormat(locale, options).format(new Date(updatedAt))}`;

    formattingLocale.current = "de";
    expect(mobileClientUpdatedAtLabel(updatedAt)).toBe(label("de"));

    formattingLocale.current = "ja";
    expect(mobileClientUpdatedAtLabel(updatedAt)).toBe(label("ja"));
  });
});
