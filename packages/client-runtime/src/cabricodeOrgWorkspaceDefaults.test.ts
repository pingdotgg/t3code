import {
  type CabriCodeActiveOrgState,
  CabriCodeOrgId,
  type CabriCodeOrgWorkspaceDefaults,
} from "@t3tools/contracts/cabricodeCloud";
import type { ServerConfig } from "@t3tools/contracts/server";
import { DEFAULT_MOBILE_THEME_ID, getMobileThemeColors } from "@t3tools/shared/mobileTheme";
import { createVividThemeColors } from "@t3tools/shared/themeColors";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import {
  mobileOrgDefaultsPatch,
  mobileOrgThemes,
  resolveOrgMobileThemeIds,
} from "./cabricodeMobileOrgDefaults.ts";
import {
  lockedOrgThemeId,
  orgDefaultsToApply,
  orgThemeDefinitions,
  withOrgModels,
} from "./cabricodeOrgWorkspaceDefaults.ts";
import {
  decodeOrgWorkspaceDefaults,
  followOrgDefaults,
} from "./state/cabricodeOrgWorkspaceDefaults.ts";

const FIRST = "2026-12-01T10:00:00.000Z";
const LATER = "2026-12-02T10:00:00.000Z";
const NOTHING_APPLIED = {};

const brand = (accent = "#cc3300", css?: string) =>
  ({
    themeId: "brand",
    label: "Brand",
    definition: {
      appearance: "dark",
      colors: createVividThemeColors("dark", "#101014", accent),
      ...(css && { css }),
    },
  }) as unknown as CabriCodeOrgWorkspaceDefaults["themes"][number];

const defaults = (
  over: Partial<Record<keyof CabriCodeOrgWorkspaceDefaults, unknown>> = {},
): CabriCodeOrgWorkspaceDefaults =>
  ({
    orgId: "acme",
    organizationName: "Acme",
    themes: [brand()],
    defaultThemeId: "brand",
    defaultThemeSetAt: FIRST,
    themeLocked: false,
    defaultAppearance: null,
    defaultAppearanceSetAt: null,
    defaultSidebarRowLayout: null,
    defaultSidebarRowLayoutSetAt: null,
    recommendedModels: [],
    hiddenModels: [],
    defaultProvider: null,
    defaultModel: null,
    ...over,
  }) as CabriCodeOrgWorkspaceDefaults;

describe("an organization's default theme", () => {
  it("applies once, and again when the organization sets it again", () => {
    const first = orgDefaultsToApply({
      defaults: defaults(),
      applied: NOTHING_APPLIED,
      themeId: null,
    });
    expect(first?.theme).toEqual({ id: "org:acme:brand", ownAppearance: "dark" });
    expect(first?.applied).toEqual({ acme: { theme: `org:acme:brand@${FIRST}` } });

    const applied = first!.applied;
    // The person chose another theme since, which stays.
    expect(orgDefaultsToApply({ defaults: defaults(), applied, themeId: "ocean" })).toBeNull();
    const pushed = defaults({ defaultThemeSetAt: LATER });
    expect(orgDefaultsToApply({ defaults: pushed, applied, themeId: "ocean" })?.theme?.id).toBe(
      "org:acme:brand",
    );
  });

  it("replaces a theme of the organization the person switched from", () => {
    const applied = { acme: { theme: `org:acme:brand@${FIRST}` } };
    const next = (themeId: string) =>
      orgDefaultsToApply({ defaults: defaults(), applied, themeId })?.theme?.id;
    expect(next("org:globex:brand")).toBe("org:acme:brand");
    expect(next("org:acme:other")).toBeUndefined();
  });

  it("is enforced without a change to the person's own choice when locked", () => {
    const locked = defaults({ themeLocked: true });
    expect(lockedOrgThemeId(locked)).toBe("org:acme:brand");
    expect(
      orgDefaultsToApply({ defaults: locked, applied: NOTHING_APPLIED, themeId: "ocean" }),
    ).toBeNull();
    expect(lockedOrgThemeId(defaults({ themeLocked: true, defaultThemeId: null }))).toBeNull();
  });

  it("leaves out CSS that loads remote files, whatever the cloud let through", () => {
    const [theme] = orgThemeDefinitions(
      defaults({ themes: [brand("#cc3300", "body{background:url(https://evil.test/a.png)}")] }),
    );
    expect(theme?.css).toBeUndefined();
  });
});

describe("an organization's themes on mobile", () => {
  const chosen = { light: "ocean", dark: "ocean" } as const;

  it("shows the enforced theme over the chosen one, and the chosen one again after", () => {
    const locked = mobileOrgThemes(defaults({ themeLocked: true }));
    const { light, dark } = resolveOrgMobileThemeIds(chosen, locked);
    expect(light).toBe(dark);
    expect(getMobileThemeColors(dark as "ocean", "dark")).toMatchObject(
      orgThemeDefinitions(defaults())[0]!.colors,
    );
    expect(resolveOrgMobileThemeIds(chosen, mobileOrgThemes(null))).toEqual(chosen);
  });

  it("draws an edited theme anew, and the stock theme once the organization is left", () => {
    const patch = mobileOrgDefaultsPatch(defaults(), chosen, undefined);
    // The theme is dark only, so the light half stays the person's.
    expect(Object.keys(patch!.themes!)).toEqual(["dark"]);
    const stored = { ...chosen, ...patch!.themes };
    const edited = mobileOrgThemes(defaults({ themes: [brand("#0033cc")] }));
    const { dark } = resolveOrgMobileThemeIds(stored, edited);
    expect(dark).toBe(edited.themes[0]!.id);
    expect(dark).not.toBe(stored.dark);
    expect(resolveOrgMobileThemeIds(stored, mobileOrgThemes(null)).dark).toBe(
      DEFAULT_MOBILE_THEME_ID,
    );
  });
});

describe("an organization's models", () => {
  const config = {
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [{ slug: "big", isDefault: true }, { slug: "small" }, { slug: "old" }],
      },
    ],
    settings: { providerModelPreferences: { codex: { hiddenModels: ["big"], modelOrder: [] } } },
  } as unknown as ServerConfig;

  it("adds to what the person hides and orders, and leaves the server's config alone", () => {
    const org = {
      recommendedModels: ["codex/small"],
      hiddenModels: ["claudeAgent/big", "codex/old"],
      defaultProvider: "codex",
      defaultModel: "small",
    } as unknown as Parameters<typeof withOrgModels>[1];
    const before = JSON.stringify(config);
    const curated = withOrgModels(config, org);
    const preferences = Object.values(curated.settings.providerModelPreferences ?? {})[0]!;
    expect(preferences.hiddenModels).toEqual(expect.arrayContaining(["big", "old"]));
    expect(preferences.modelOrder).toContain("small");
    expect(curated.providers[0]!.models.map(({ isDefault }) => isDefault)).toEqual([
      false,
      true,
      false,
    ]);
    expect(withOrgModels(config, org)).toBe(curated);
    expect(withOrgModels(config, null)).toBe(config);
    expect(JSON.stringify(config)).toBe(before);
  });
});

it("keeps the last answer when a read fails, and drops it when no organization answers", () => {
  const registry = AtomRegistry.make();
  const remoteAtom = Atom.make<
    AsyncResult.AsyncResult<CabriCodeOrgWorkspaceDefaults | null, string>
  >(AsyncResult.initial(true));
  const activeOrgAtom = Atom.make<AsyncResult.AsyncResult<CabriCodeActiveOrgState, string>>(
    AsyncResult.initial(true),
  );
  const activate = (orgId: string | null) =>
    registry.set(
      activeOrgAtom,
      AsyncResult.success({
        activeOrganizationId: orgId === null ? null : CabriCodeOrgId.make(orgId),
        organizations: [],
      }),
    );
  let stored: string | null = null;
  const follower = followOrgDefaults({
    registry,
    remoteAtom,
    activeOrgAtom,
    read: () => stored,
    save: (next) => {
      stored = next;
    },
  });
  registry.set(remoteAtom, AsyncResult.success(defaults()));
  expect(decodeOrgWorkspaceDefaults(stored)?.organizationName).toBe("Acme");
  registry.set(remoteAtom, AsyncResult.fail("offline"));
  expect(decodeOrgWorkspaceDefaults(stored)?.organizationName).toBe("Acme");
  activate("acme");
  expect(decodeOrgWorkspaceDefaults(stored)?.organizationName).toBe("Acme");
  registry.set(remoteAtom, AsyncResult.success(null));
  expect(stored).toBeNull();

  // The next org may refuse this sign-in, and then nothing of the last one stays either.
  for (const next of ["globex", null]) {
    activate("acme");
    registry.set(remoteAtom, AsyncResult.success(defaults()));
    registry.set(remoteAtom, AsyncResult.fail("MFA_REQUIRED"));
    expect(stored).not.toBeNull();
    activate(next);
    expect(stored).toBeNull();
  }
  follower.stop();
});
