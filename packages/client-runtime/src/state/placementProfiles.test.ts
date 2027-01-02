import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PlacementProfiles } from "@t3tools/contracts/placement";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import { createSettingsSaveQueue, saveUnifiedSettings } from "../settingsSaveQueue.ts";
import {
  addPlacementEntry,
  addPlacementProfile,
  addPlacementProfileEntry,
  listablePlacementProfiles,
  movePlacementEntry,
  placementProfileIdFor,
  putPlacementEntry,
  removePlacementEntry,
  removePlacementProfile,
  replacePlacementEntrySelection,
  setPlacementEntryEnabled,
  unifiedPlacementProfiles,
} from "./placementProfiles.ts";
import { unifiedPlacementRuleAccounts } from "./placementRules.ts";

const claude = (model: string) => ({ instanceId: ProviderInstanceId.make("claudeAgent"), model });
const a = claude("claude-a/opus");
const b = claude("claude-b/opus");

const coding: PlacementProfiles = {
  coding: {
    label: "Coding",
    entries: [
      { selection: a, enabled: true },
      { selection: b, enabled: true },
    ],
  },
};

const models = (profiles: PlacementProfiles, id: string) =>
  profiles[id]!.entries.map((entry) =>
    "profile" in entry ? entry.profile : entry.selection.model,
  );

describe("placement profile editing", () => {
  it("names a new profile with the next free number and derives its id", () => {
    expect(placementProfileIdFor("Deep Review!", [])).toBe("deep-review");
    expect(placementProfileIdFor("Coding", ["coding", "coding-2"])).toBe("coding-3");
    expect(placementProfileIdFor("✨", [])).toBe("profile");
    const added = addPlacementProfile(coding, "Profile");
    expect(added.id).toBe("profile-2");
    expect(added.profiles["profile-2"]).toEqual({ label: "Profile 2", entries: [] });
    const next = addPlacementProfile(added.profiles, "Profile");
    expect(next.profiles[next.id]!.label).toBe("Profile 3");
  });

  it("orders, toggles, swaps and removes accounts without duplicates", () => {
    expect(
      addPlacementEntry(coding, "coding", claude("claude-a/opus")).coding!.entries,
    ).toHaveLength(2);
    expect(models(movePlacementEntry(coding, "coding", 1, -1), "coding")).toEqual([
      "claude-b/opus",
      "claude-a/opus",
    ]);
    expect(movePlacementEntry(coding, "coding", 0, -1)).toEqual(coding);
    expect(setPlacementEntryEnabled(coding, "coding", 0, false).coding!.entries[0]!.enabled).toBe(
      false,
    );
    expect(replacePlacementEntrySelection(coding, "coding", 0, b)).toEqual(coding);
    const withEffort = { ...a, options: [{ id: "effort", value: "high" }] };
    expect(
      replacePlacementEntrySelection(coding, "coding", 0, withEffort).coding!.entries[0],
    ).toEqual({ selection: withEffort, enabled: true });
    expect(putPlacementEntry(coding, "coding", a, withEffort)).toEqual(
      replacePlacementEntrySelection(coding, "coding", 0, withEffort),
    );
    expect(models(putPlacementEntry(coding, "coding", null, claude("c")), "coding")).toEqual([
      "claude-a/opus",
      "claude-b/opus",
      "c",
    ]);
    expect(removePlacementEntry(coding, "coding", 0).coding!.entries).toEqual([
      { selection: b, enabled: true },
    ]);
  });

  it("lists other profiles among the accounts, never in a loop, and drops a removed one", () => {
    let profiles: PlacementProfiles = {
      ...coding,
      all: { label: "All", entries: [] },
      review: { label: "Review", entries: [] },
    };
    profiles = addPlacementProfileEntry(profiles, "all", "review");
    profiles = addPlacementEntry(profiles, "all", a);
    profiles = addPlacementProfileEntry(profiles, "all", "coding");
    profiles = addPlacementProfileEntry(profiles, "coding", "review");
    expect(models(profiles, "all")).toEqual(["review", "claude-a/opus", "coding"]);
    expect(models(movePlacementEntry(profiles, "all", 2, -1), "all")).toEqual([
      "review",
      "coding",
      "claude-a/opus",
    ]);
    // review is under all and coding, so it may list neither; coding may not list all.
    expect(listablePlacementProfiles(profiles, "review")).toEqual([]);
    expect(listablePlacementProfiles(profiles, "coding")).toEqual([]);
    expect(listablePlacementProfiles(profiles, "all")).toEqual([]);

    const removed = removePlacementProfile(profiles, "review");
    expect(Object.keys(removed)).toEqual(["coding", "all"]);
    expect(models(removed, "all")).toEqual(["claude-a/opus", "coding"]);
    expect(removed.coding).toEqual(coding.coding);
  });
});

describe("profiles and rules of several environments", () => {
  const review: PlacementProfiles = {
    review: { label: "Review", entries: [{ selection: b, enabled: true }] },
  };

  it("lists every environment's profiles, so saving the list to all of them loses none", () => {
    const unified = unifiedPlacementProfiles([
      { placementProfiles: coding },
      { placementProfiles: { ...review, coding: { label: "Other", entries: [] } } },
    ]);
    expect(unified).toEqual({ ...coding, ...review });
  });

  it("never unites profiles into a loop, which a server refuses", () => {
    const listing = (profile: string) => [{ profile, enabled: true }];
    const unified = unifiedPlacementProfiles([
      { placementProfiles: { x: { label: "X", entries: listing("y") } } },
      { placementProfiles: { y: { label: "Y", entries: listing("x") } } },
    ]);
    expect(unified.y).toEqual({ label: "Y", entries: [] });
  });

  it("keeps a rule that only a later environment has", () => {
    const environment = (placementRules: Record<string, { minWeeklyPercent: number }>) => ({
      settings: { placementProfiles: {}, placementRules },
      providers: [],
      sources: [],
    });
    const accounts = unifiedPlacementRuleAccounts(
      [
        environment({ codex: { minWeeklyPercent: 20 } }),
        environment({ codex: { minWeeklyPercent: 50 }, grok: { minWeeklyPercent: 30 } }),
      ],
      0,
    );
    expect(accounts.map(({ key, rule }) => [key, rule?.minWeeklyPercent])).toEqual([
      ["codex", 20],
      ["grok", 30],
    ]);
  });

  it("keeps every quick edit on all environments while their copies lag behind", async () => {
    const ids = [EnvironmentId.make("a"), EnvironmentId.make("b")];
    const shown = { ...DEFAULT_SERVER_SETTINGS, placementProfiles: coding };
    const servers = new Map(ids.map((id) => [id, shown]));
    // The copies never hear of a save here, as before a server's push arrives.
    const queue = createSettingsSaveQueue(() => shown);
    const targets = ids.map((environmentId) => ({
      environment: { environmentId, label: environmentId, serverConfig: { settings: shown } },
    }));
    const save = (update: (profiles: PlacementProfiles) => PlacementProfiles) =>
      saveUnifiedSettings(
        targets,
        (settings) => ({ placementProfiles: update(unifiedPlacementProfiles(settings)) }),
        queue,
        async (environmentId, patch) => {
          const saved = applyServerSettingsPatch(servers.get(environmentId)!, patch);
          servers.set(environmentId, saved);
          return AsyncResult.success(saved);
        },
      );
    const edited = { ...claude("c"), options: [{ id: "effort", value: "high" }] };
    await Promise.all([
      save((profiles) => putPlacementEntry(profiles, "coding", a, claude("c"))),
      save((profiles) => putPlacementEntry(profiles, "coding", claude("c"), edited)),
    ]);
    await save((profiles) => removePlacementEntry(profiles, "coding", 1));
    for (const id of ids) {
      expect(servers.get(id)!.placementProfiles.coding!.entries).toEqual([
        { selection: edited, enabled: true },
      ]);
    }
  });
});
