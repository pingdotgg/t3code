import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { migrateHomeGroupsSettings } from "./home.ts";
import { ServerSettings } from "./settings.ts";

const decodeSettings = Schema.decodeUnknownSync(ServerSettings);
const group = { id: "work", name: "Work", threadId: "home:work", watchAll: true, watches: [] };
const off = { threadId: null, watchAll: false, watches: [] };

describe("migrateHomeGroupsSettings", () => {
  it("keeps the default Home thread and its watches even when a group comes first", () => {
    const home = {
      threadId: "home:abc",
      watchAll: true,
      watches: [{ environmentId: "hub", threadId: "home-launched:x", reason: "launched" }],
    };
    const migrated = migrateHomeGroupsSettings({
      enableAgentBrowserAccess: true,
      homes: [group, { id: "home", name: "Home", ...home }],
    });
    expect(migrated).toEqual({ enableAgentBrowserAccess: true, home });
    expect(decodeSettings(migrated).home).toEqual(home);
  });

  it("keeps Home off when only a group was on", () => {
    const migrated = migrateHomeGroupsSettings({
      homes: [{ id: "home", name: "Home", ...off }, group],
    });
    expect(migrated).toEqual({ home: off });
  });

  it("drops groups without promoting one when the default Home is missing", () => {
    const migrated = migrateHomeGroupsSettings({ homes: [group] });
    expect(migrated).toEqual({});
    expect(decodeSettings(migrated).home).toEqual(off);
  });

  it("keeps an existing home and discards any leftover homes", () => {
    const current = { home: { ...off, threadId: "home:current" } };
    expect(migrateHomeGroupsSettings({ ...current, homes: [{ id: "home", ...off }] })).toEqual(
      current,
    );
    expect(migrateHomeGroupsSettings(current)).toEqual(current);
  });

  it("defaults Home to off when neither key is present", () => {
    expect(decodeSettings(migrateHomeGroupsSettings({})).home).toEqual(off);
  });
});
