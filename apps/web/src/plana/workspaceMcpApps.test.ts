import {
  applyManagedClientSettings,
  DEFAULT_CLIENT_SETTINGS,
  filterUnlockedClientSettingsPatch,
  type ManagedPolicySummary,
} from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  fetchWorkspaceMcpApps,
  getWorkspaceMcpAppsSnapshot,
  parseWorkspaceMcpUiLink,
} from "./workspaceMcpApps";

const policyHiding = (locked: boolean): ManagedPolicySummary => ({
  organization: "Acme Fastigheter",
  lockedSettings: [],
  clientSettings: { planaHiddenApps: { value: ["plana-mallar"], locked } },
});

/** What the sidebar hides once a user who prefers to see every app has saved that choice. */
const hiddenFor = (policy: ManagedPolicySummary) =>
  applyManagedClientSettings({
    persisted: { ...DEFAULT_CLIENT_SETTINGS, planaHiddenApps: [] },
    persistedKeys: new Set(["planaHiddenApps"]),
    policy,
    shell: "plana",
  }).planaHiddenApps;

describe("hidden workspace MCP apps under a policy", () => {
  it("applies an organization's default to a user who has not chosen", () => {
    const resolved = applyManagedClientSettings({
      persisted: DEFAULT_CLIENT_SETTINGS,
      persistedKeys: new Set(),
      policy: policyHiding(false),
      shell: "plana",
    });
    expect(resolved.planaHiddenApps).toEqual(["plana-mallar"]);
  });

  it("lets a user override an unlocked hidden list", () => {
    expect(hiddenFor(policyHiding(false))).toEqual([]);
    expect(filterUnlockedClientSettingsPatch({ planaHiddenApps: [] }, policyHiding(false))).toEqual(
      { planaHiddenApps: [] },
    );
  });

  it("keeps a locked hidden list whatever the user saved or tries to change", () => {
    expect(hiddenFor(policyHiding(true))).toEqual(["plana-mallar"]);
    expect(filterUnlockedClientSettingsPatch({ planaHiddenApps: [] }, policyHiding(true))).toEqual(
      {},
    );
  });
});

describe("parseWorkspaceMcpUiLink", () => {
  it("parses root app and child item ui:// resource URIs", () => {
    expect(parseWorkspaceMcpUiLink("ui://executor/plana-mallar/index.html")).toEqual({
      slug: "plana-mallar",
      itemId: null,
    });
    expect(
      parseWorkspaceMcpUiLink("ui://executor/plana-demo-dashboard/items/prop_sodra_hamnen"),
    ).toEqual({
      slug: "plana-demo-dashboard",
      itemId: "prop_sodra_hamnen",
    });
    expect(parseWorkspaceMcpUiLink("https://example.test/docs")).toBeNull();
  });
});

describe("fetchWorkspaceMcpApps", () => {
  afterEach(() => {
    Reflect.deleteProperty(globalThis, "window");
    vi.unstubAllGlobals();
  });

  it("keeps the latest refresh when an older one resolves after it", async () => {
    const answers: Array<(slug: string) => void> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            answers.push((slug) =>
              resolve(
                Response.json({
                  pages: [{ slug }],
                  sidebarItemsBySlug: {},
                  status: { configured: false },
                }),
              ),
            );
          }),
      ),
    );

    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { location: { href: "http://127.0.0.1:3773/", origin: "http://127.0.0.1:3773" } },
    });

    const older = fetchWorkspaceMcpApps(true);
    const newer = fetchWorkspaceMcpApps(true);
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1]!("plana-lagstiftning");
    await newer;
    answers[0]!("plana-mallar");
    await older;

    expect(getWorkspaceMcpAppsSnapshot().pages.map((page) => page.slug)).toEqual([
      "plana-lagstiftning",
    ]);
  });
});
