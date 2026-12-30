import { asOrgAdmin, AT, buttonTag, fakeCloud, formOf, openPage, refusal } from "../testkit/admin";

import { CabriCodeOrgThemesState } from "@t3tools/contracts/cabricodeAdmin";
import { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { createTheme, deleteTheme, themeOfForm } from "../components/appearance/CustomThemes";
import { dashboardColors } from "../lib/orgTheme";
import { createVividThemeColors } from "../lib/sharedThemes";
import { draftOfTheme, importTheme, NEW_THEME, themeInputOf } from "../lib/themeDraft";
import { changedDefaults, ROW_LAYOUTS, rowLayoutValue } from "../lib/workspaceDefaults";
import { sidebarRowLayoutProblem } from "../../../../packages/shared/src/sidebarRowLayout.ts";
import { AppearancePage } from "./Appearance";

const orgId = CabriCodeOrgId.make("org_acme");
const PATH = "/v1/admin/orgs/org_acme/themes";
const org = (suspendedAt: string | null = null) => ({
  id: orgId,
  name: "Acme",
  slug: "acme",
  createdAt: AT,
  memberCount: 1,
  environmentCount: 0,
  suspendedAt,
  suspendedReason: null,
});

const darkColors = createVividThemeColors("dark", "#101014", "#cc3300");
const state = {
  themes: [
    {
      themeId: "brand",
      label: "Brand",
      definition: { appearance: "dark", colors: darkColors },
      createdByUserId: null,
      createdAt: AT,
      updatedAt: AT,
    },
  ],
  builtInThemes: [
    { themeId: "", label: "Stock", appearances: ["light", "dark"] },
    { themeId: "ocean", label: "Ocean", appearances: ["light", "dark"] },
  ],
  defaults: {
    defaultThemeId: "brand",
    defaultThemeSetAt: AT,
    themeLocked: false,
    defaultAppearance: null,
    defaultAppearanceSetAt: null,
    defaultSidebarRowLayout: null,
    defaultSidebarRowLayoutSetAt: null,
    recommendedModels: ["codex/gpt-5.5"],
    hiddenModels: [],
    defaultProvider: null,
    defaultModel: null,
  },
};
const decoded = Schema.decodeUnknownSync(CabriCodeOrgThemesState)(state);
const answers = (suspendedAt: string | null = null) => ({
  ...asOrgAdmin,
  "GET /v1/admin/orgs": () => Response.json({ orgs: [org(suspendedAt)] }),
  [`GET ${PATH}`]: () => Response.json(state),
});

const vscodeTheme = (type: "light" | "dark") =>
  JSON.stringify({
    name: "Acme Night",
    type,
    colors: {
      "editor.background": type === "dark" ? "#101014" : "#fafafa",
      "editor.foreground": type === "dark" ? "#eeeeee" : "#111111",
    },
    tokenColors: [{ scope: "keyword", settings: { foreground: "#cc3300" } }],
  });

describe("Appearance page", () => {
  it("lets the default theme be edited and not deleted, and a suspended org only be read", async () => {
    fakeCloud(answers());
    const html = await (await openPage("/appearance", AppearancePage)).html();
    expect(buttonTag(html, "Edit Brand")).toBeDefined();
    expect(buttonTag(html, "Delete Brand")).toContain('disabled=""');
    expect(buttonTag(html, "Re-push default to team")).not.toContain('disabled=""');

    fakeCloud(answers(AT));
    const suspended = await (await openPage("/appearance", AppearancePage)).html();
    expect(suspended).toContain("read-only");
    expect(buttonTag(suspended, "Edit Brand")).toBeUndefined();
    expect(buttonTag(suspended, "Re-push default to team")).toBeUndefined();
  });

  it("keeps the server's reason when a theme is in use", async () => {
    fakeCloud({
      ...answers(),
      [`DELETE ${PATH}/brand`]: () =>
        refusal("CabriCodeConflictError", 409, "This is the organization's default theme."),
    });
    const page = await openPage("/appearance", AppearancePage);
    await expect(page.mutate(() => deleteTheme(orgId, "brand"))).rejects.toMatchObject({
      detail: "This is the organization's default theme.",
    });
  });
});

describe("theme studio", () => {
  it("makes one theme of a light and a dark VS Code file, and sends it", async () => {
    const cloud = fakeCloud({
      ...answers(),
      [`POST ${PATH}`]: ({ body }) =>
        Response.json({ ...(body as object), createdByUserId: null, createdAt: AT, updatedAt: AT }),
    });
    const draft = importTheme(vscodeTheme("light"), importTheme(vscodeTheme("dark"), null));
    expect(draft).toMatchObject({ label: "Acme Night", themeId: "acme-night" });
    expect(Object.keys(draft.modes).sort()).toEqual(["dark", "light"]);
    await createTheme(orgId, themeOfForm(formOf({ draft: JSON.stringify(draft) })));
    expect(cloud.to(`POST ${PATH}`)[0]?.body).toMatchObject({
      themeId: "acme-night",
      definition: { appearance: "light", variants: { dark: {} }, syntax: { dark: {} } },
    });
  });

  it("refuses what the cloud would, before it is sent", () => {
    const named = { ...NEW_THEME, label: "Brand", themeId: "brand" };
    const detail = (run: () => unknown) => {
      try {
        run();
      } catch (error) {
        return (error as { detail?: string }).detail;
      }
      return undefined;
    };
    expect(detail(() => themeInputOf(named))).toBeUndefined();
    expect(
      detail(() => themeInputOf({ ...named, css: "body{background:url(https://evil.test/a)}" })),
    ).toContain("loads files");
    expect(detail(() => themeInputOf({ ...named, themeId: "ocean" }))).toContain("built-in");
    expect(detail(() => importTheme("{ nope", null))).toContain("not valid JSON");
    expect(detail(() => themeOfForm(formOf({ draft: "null" })))).toContain("theme file first");
  });

  it("opens a saved theme as it was saved", () => {
    const [theme] = decoded.themes;
    expect(themeInputOf(draftOfTheme(theme!)).definition).toEqual(theme!.definition);
  });
});

it("sends only the defaults that changed", () => {
  expect(
    changedDefaults(decoded.defaults, {
      defaultThemeId: "brand",
      themeLocked: true,
      recommendedModels: ["codex/gpt-5.5"],
    }),
  ).toEqual({ themeLocked: true });
});

it("offers row layouts that the cloud accepts", () => {
  for (const { value, layout } of ROW_LAYOUTS) {
    expect(sidebarRowLayoutProblem(layout)).toBeNull();
    expect(rowLayoutValue(layout)).toBe(value);
  }
});

it("paints the dashboard in the default theme, for the appearances it has", () => {
  expect(dashboardColors(decoded)).toEqual({ dark: decoded.themes[0]!.definition.colors });
  const stock = { ...decoded, defaults: { ...decoded.defaults, defaultThemeId: "" } };
  expect(dashboardColors(stock)).toBeNull();
});
