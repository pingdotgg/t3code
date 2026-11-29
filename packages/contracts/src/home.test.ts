import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { EnvironmentId, ThreadId } from "./baseSchemas.ts";
import {
  DEFAULT_HOME_ID,
  defaultHome,
  type Home,
  HomeEnableInput,
  HomeId,
  HomeTarget,
  homesOn,
  migrateLegacyHomeSettings,
  watchedByAnyHome,
} from "./home.ts";
import { ServerSettings } from "./settings.ts";

const decodeSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeTarget = Schema.decodeSync(HomeTarget);
const decodeEnable = Schema.decodeSync(HomeEnableInput);
const environmentId = EnvironmentId.make("hub");

const home = (id: string, name: string, threadId: string | null, watches: Home["watches"] = []) =>
  ({
    id: HomeId.make(id),
    name,
    threadId: threadId === null ? null : ThreadId.make(threadId),
    watchAll: false,
    watches,
  }) satisfies Home;

describe("migrateLegacyHomeSettings", () => {
  it("keeps a Home that is on, with its watches, as the default Home", () => {
    const legacy = {
      enableAgentBrowserAccess: true,
      home: {
        threadId: "home:abc",
        watchAll: true,
        watches: [{ environmentId: "hub", threadId: "home-launched:x", reason: "launched" }],
      },
    };
    const settings = decodeSettings(migrateLegacyHomeSettings(legacy));
    expect(settings.homes).toEqual([
      {
        id: "home",
        name: "Home",
        threadId: "home:abc",
        watchAll: true,
        watches: [{ environmentId: "hub", threadId: "home-launched:x", reason: "launched" }],
      },
    ]);
    expect(settings.enableAgentBrowserAccess).toBe(true);
    expect(migrateLegacyHomeSettings(legacy)).not.toHaveProperty("home");
  });

  it("prefers homes when a file holds both, and leaves new files alone", () => {
    const homes = [home("home", "Home", null)];
    expect(migrateLegacyHomeSettings({ home: { threadId: "home:old" }, homes })).toEqual({
      homes,
    });
    const current = { homes };
    expect(migrateLegacyHomeSettings(current)).toBe(current);
  });

  it("reads a file without either key as no Homes, with the default Home off", () => {
    const { homes } = decodeSettings(migrateLegacyHomeSettings({}));
    expect(homes).toEqual([]);
    expect(defaultHome(homes)).toMatchObject({ id: DEFAULT_HOME_ID, threadId: null });
  });
});

describe("Home RPC inputs from before groups", () => {
  it("mean the default Home when they send no homeId", () => {
    expect(decodeTarget({})).toEqual({ homeId: DEFAULT_HOME_ID });
    const modelSelection = { instanceId: "codex", model: "gpt-5" };
    expect(decodeEnable({ modelSelection })).toMatchObject({
      homeId: DEFAULT_HOME_ID,
    });
    expect(decodeTarget({ homeId: "automations" })).toEqual({
      homeId: "automations",
    });
  });
});

describe("HomeId", () => {
  it("is a short lowercase slug", () => {
    const valid = Schema.is(HomeId);
    expect(valid("automations")).toBe(true);
    expect(valid("harness-changes-2")).toBe(true);
    expect(valid("Automations")).toBe(false);
    expect(valid("-x")).toBe(false);
    expect(valid("a".repeat(41))).toBe(false);
  });
});

describe("watchedByAnyHome", () => {
  it("watches what any Home that is on watches, launched winning", () => {
    const thread = ThreadId.make("t");
    const homes = [
      home("work", "Work", "home:w", [{ environmentId, threadId: thread, reason: "requested" }]),
      home("home", "Home", "home:h", [{ environmentId, threadId: thread, reason: "launched" }]),
      home("off", "Off", null, [
        { environmentId, threadId: ThreadId.make("ignored"), reason: "launched" },
      ]),
    ];
    expect(homesOn(homes).map((entry) => entry.id)).toEqual([DEFAULT_HOME_ID, "work"]);
    expect(watchedByAnyHome(homes)).toEqual({
      threadId: "home:h",
      watchAll: false,
      watches: [{ environmentId, threadId: thread, reason: "launched" }],
    });
  });
});
