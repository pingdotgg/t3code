import { DEFAULT_HOME_ID, EnvironmentId, HomeId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveHomeEnvironmentId } from "./home";

const id = (value: string) => EnvironmentId.make(value);
const config = (offersHome: boolean, isOn: boolean) => ({
  ...(offersHome ? { homeFolders: { [DEFAULT_HOME_ID]: "/home" } } : {}),
  settings: {
    homes: [{ id: DEFAULT_HOME_ID, threadId: isOn ? ThreadId.make("home:thread") : null }],
  },
});
const on = config(true, true);
const off = config(true, false);
const absent = config(false, false);

describe("resolveHomeEnvironmentId", () => {
  it("prefers the primary when its Home is on", () => {
    const configs = new Map([
      [id("other"), on],
      [id("primary"), on],
    ]);
    expect(resolveHomeEnvironmentId(id("primary"), configs)).toBe("primary");
  });

  it("prefers a peer whose Home is on over a primary that only offers Home", () => {
    const configs = new Map([
      [id("primary"), off],
      [id("mini-pc"), on],
    ]);
    expect(resolveHomeEnvironmentId(id("primary"), configs)).toBe("mini-pc");
    expect(resolveHomeEnvironmentId(null, configs)).toBe("mini-pc");
  });

  it("takes the first environment that is on when the primary is not", () => {
    const configs = new Map([
      [id("primary"), absent],
      [id("cloud"), off],
      [id("mini-pc"), on],
      [id("later"), on],
    ]);
    expect(resolveHomeEnvironmentId(id("primary"), configs)).toBe("mini-pc");
  });

  it("falls back to the primary, then the first environment, that offers Home while all are off", () => {
    expect(
      resolveHomeEnvironmentId(
        id("primary"),
        new Map([
          [id("peer"), off],
          [id("primary"), off],
        ]),
      ),
    ).toBe("primary");
    expect(
      resolveHomeEnvironmentId(
        id("primary"),
        new Map([
          [id("primary"), absent],
          [id("cloud"), absent],
          [id("mini-pc"), off],
          [id("later"), off],
        ]),
      ),
    ).toBe("mini-pc");
  });

  it("counts a group that is on as Home being on while the default Home is off", () => {
    const groupOnly = {
      homeFolders: { [DEFAULT_HOME_ID]: "/home" },
      settings: {
        homes: [
          { id: DEFAULT_HOME_ID, threadId: null },
          { id: HomeId.make("automations"), threadId: ThreadId.make("home:group") },
        ],
      },
    };
    const configs = new Map([
      [id("primary"), off],
      [id("mini-pc"), groupOnly],
    ]);
    expect(resolveHomeEnvironmentId(id("primary"), configs)).toBe("mini-pc");
  });

  it("is null when no environment offers Home", () => {
    expect(resolveHomeEnvironmentId(id("primary"), new Map([[id("primary"), absent]]))).toBeNull();
    expect(resolveHomeEnvironmentId(null, new Map())).toBeNull();
  });
});
