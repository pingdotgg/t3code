import * as NodeVM from "node:vm";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import indexHtml from "../../index.html?raw";
import nginxConf from "../../nginx.conf?raw";
import { getTheme, setTheme, startTheme } from "./theme";

const KEY = "cabricode:admin:theme";
const prePaint = /<script>([\s\S]*?)<\/script>/u.exec(indexHtml)?.[1] ?? "";

/** The few browser globals a theme touches. `stored: "blocked"` is a browser that refuses storage. */
const openBrowser = (stored: string | null, systemDark: boolean) => {
  const store = new Map(stored === null ? [] : [[KEY, stored]]);
  const refuse = () => {
    if (stored === "blocked") throw new Error("Storage is blocked.");
  };
  const classes = new Set<string>();
  const style = { colorScheme: "", backgroundColor: "" };
  let themeColor = "";
  const system = Object.assign(new EventTarget(), { matches: systemDark });
  const matchMedia = () => system;
  const globals = {
    window: Object.assign(new EventTarget(), { matchMedia }),
    matchMedia,
    requestAnimationFrame: (callback: () => void) => callback(),
    localStorage: {
      getItem: (key: string) => (refuse(), store.get(key) ?? null),
      setItem: (key: string, value: string) => (refuse(), void store.set(key, value)),
    },
    document: {
      documentElement: {
        style,
        classList: {
          add: (name: string) => classes.add(name),
          remove: (name: string) => classes.delete(name),
          toggle: (name: string, on: boolean) => (on ? classes.add(name) : classes.delete(name)),
        },
      },
      querySelector: () => ({
        setAttribute: (_: string, value: string) => {
          themeColor = value;
        },
      }),
    },
  };
  return {
    globals,
    store,
    painted: () => ({ classes: [...classes], ...style, themeColor }),
    setSystemDark: (matches: boolean) => {
      system.matches = matches;
      system.dispatchEvent(new Event("change"));
    },
    chooseInAnotherTab: (value: string) => {
      store.set(KEY, value);
      globals.window.dispatchEvent(Object.assign(new Event("storage"), { key: KEY }));
    },
  };
};

const start = (stored: string | null, systemDark: boolean) => {
  const browser = openBrowser(stored, systemDark);
  for (const [name, value] of Object.entries(browser.globals)) vi.stubGlobal(name, value);
  startTheme();
  return browser;
};

const DARK = {
  classes: ["dark"],
  colorScheme: "dark",
  backgroundColor: "#000000",
  themeColor: "#000000",
};
const LIGHT = {
  classes: [],
  colorScheme: "light",
  backgroundColor: "#fcfcfc",
  themeColor: "#fcfcfc",
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the first paint", () => {
  it.each([
    { stored: "dark", systemDark: false, painted: DARK },
    { stored: "light", systemDark: true, painted: LIGHT },
    { stored: "system", systemDark: true, painted: DARK },
    { stored: null, systemDark: true, painted: DARK },
    { stored: null, systemDark: false, painted: LIGHT },
    { stored: "nonsense", systemDark: true, painted: DARK },
    { stored: "blocked", systemDark: true, painted: DARK },
  ])("of $stored, system dark $systemDark, is what the app keeps", (row) => {
    const beforeApp = openBrowser(row.stored, row.systemDark);
    NodeVM.runInNewContext(prePaint, beforeApp.globals);
    expect(beforeApp.painted()).toEqual(row.painted);
    expect(start(row.stored, row.systemDark).painted()).toEqual(row.painted);
  });

  it("is allowed by the policy the image serves", async () => {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(prePaint));
    const hash = btoa(String.fromCharCode(...new Uint8Array(digest)));
    expect(nginxConf).toContain(`script-src 'self' 'sha256-${hash}'`);
  });
});

describe("choosing a theme", () => {
  it("keeps the choice, whatever the system does", () => {
    const browser = start(null, false);
    setTheme("dark");
    expect(browser.store.get(KEY)).toBe("dark");
    browser.setSystemDark(false);
    expect(browser.painted()).toEqual(DARK);
  });

  it("follows the system again once asked to", () => {
    const browser = start("light", true);
    setTheme("system");
    expect(browser.painted()).toEqual(DARK);
    browser.setSystemDark(false);
    expect(browser.painted()).toEqual(LIGHT);
  });

  it("follows a choice made in another tab", () => {
    const browser = start("light", false);
    browser.chooseInAnotherTab("dark");
    expect(getTheme()).toBe("dark");
    expect(browser.painted()).toEqual(DARK);
  });

  it("still changes in a browser that stores nothing", () => {
    const browser = start("blocked", false);
    setTheme("dark");
    expect(getTheme()).toBe("dark");
    expect(browser.painted()).toEqual(DARK);
  });
});
