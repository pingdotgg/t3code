import { asOrgAdmin, asSuperadmin, AT, fakeCloud, openPage } from "../testkit/admin";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { isModEnter, isPaletteShortcut } from "../lib/shortcuts";
import { CommandMenu, matchesCommand } from "./CommandPalette";

afterEach(() => void vi.unstubAllEnvs());

const org = (id: string, name: string) => ({
  id,
  name,
  slug: name.toLowerCase(),
  createdAt: AT,
  memberCount: 1,
  environmentCount: 0,
  suspendedAt: null,
  suspendedReason: null,
});

/** What each option of the palette reads as, on a page narrowed to Acme. */
const optionsFor = async (answers: typeof asSuperadmin) => {
  fakeCloud({
    ...answers,
    "GET /v1/admin/orgs": () =>
      Response.json({ orgs: [org("org_acme", "Acme"), org("org_globex", "Globex")] }),
  });
  const page = await openPage("/?org=org_acme", () => <CommandMenu onDone={() => {}} />);
  return [...(await page.html()).matchAll(/<div[^>]*role="option"[^>]*>(.*?)<\/div>/gu)].map(
    ([, content = ""]) =>
      content
        .replaceAll(/<[^>]+>/gu, " ")
        .replaceAll(/\s+/gu, " ")
        .trim(),
  );
};

describe("the command palette", () => {
  it("offers a superadmin every page, every organization and the web app", async () => {
    vi.stubEnv("VITE_CABRICODE_WEB_URL", "https://app.example.test");
    expect(await optionsFor(asSuperadmin)).toEqual([
      "Overview",
      "Analytics",
      "Organizations",
      "Environments",
      "Shared threads",
      "Issues",
      "Policies",
      "Appearance",
      "Skills",
      "Sandboxes",
      "Users",
      "Single sign-on",
      "Audit logs",
      "Integrations",
      "All organizations",
      "Acme acme (current)",
      "Globex globex",
      "Theme: Light",
      "Theme: Dark",
      "Theme: System (current)",
      "Open CabriCode",
      "Sign out",
    ]);
  });

  it("keeps what only a superadmin may do from an org admin", async () => {
    vi.stubEnv("VITE_CABRICODE_WEB_URL", "");
    const options = await optionsFor(asOrgAdmin);
    expect(options).toContain("Acme acme (current)");
    for (const hidden of ["Users", "All organizations", "Open CabriCode"]) {
      expect(options).not.toContain(hidden);
    }
  });

  it("finds a command by its title, subtitle or keywords, in any case and order", () => {
    const command = { title: "Theme: Dark", subtitle: "appearance", keywords: "night" };
    for (const query of ["", "dark theme", "APPEAR", "night"]) {
      expect(matchesCommand(command, query)).toBe(true);
    }
    expect(matchesCommand(command, "dark mode")).toBe(false);
  });
});

describe("keyboard shortcuts", () => {
  const press = (key: string, held: Partial<Parameters<typeof isModEnter>[0]> = {}) => ({
    key,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    ...held,
  });

  it("open the palette with the platform's own modifier, and not while composing", () => {
    expect(isPaletteShortcut(press("k", { metaKey: true }), true)).toBe(true);
    expect(isPaletteShortcut(press("K", { ctrlKey: true }), false)).toBe(true);
    expect(isPaletteShortcut(press("k", { ctrlKey: true }), true)).toBe(false);
    expect(isPaletteShortcut(press("k", { metaKey: true }), false)).toBe(false);
    expect(isPaletteShortcut(press("k", { ctrlKey: true, shiftKey: true }), false)).toBe(false);
    expect(isPaletteShortcut(press("k", { ctrlKey: true, isComposing: true }), false)).toBe(false);
    expect(isPaletteShortcut(press("k"), false)).toBe(false);
  });

  it("submit a form with either modifier, and not while composing", () => {
    expect(isModEnter(press("Enter", { metaKey: true }))).toBe(true);
    expect(isModEnter(press("Enter", { ctrlKey: true }))).toBe(true);
    expect(isModEnter(press("Enter"))).toBe(false);
    expect(isModEnter(press("Enter", { ctrlKey: true, isComposing: true }))).toBe(false);
  });
});
