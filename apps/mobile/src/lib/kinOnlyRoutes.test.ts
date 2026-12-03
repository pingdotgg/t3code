import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { shouldHandleAppLink } from "./appLinking";

import {
  isHomeLinkState,
  kinOnlyLinkState,
  kinOnlyRouteNames,
  kinOnlyScreens,
} from "./kinOnlyRoutes";

const allowed = kinOnlyRouteNames(["KinChats", "KinChat", "KinWork"]);
const home = { routes: [{ name: "Home" }] };

describe("kinOnlyScreens", () => {
  const screens = { Home: 1, Thread: 2, PullRequest: 3, KinChat: 4, KinChats: 5, SettingsUsage: 6 };

  it("registers every screen in a build that also has the coding app", () => {
    expect(kinOnlyScreens(screens, null)).toBe(screens);
  });

  it("registers no coding screen, and no second chat list, in a Kin-only build", () => {
    expect(Object.keys(kinOnlyScreens(screens, allowed))).toEqual(["Home", "KinChat"]);
  });
});

describe("kinOnlyLinkState", () => {
  it("opens Home when the OS delivers a hosted coding thread to Avalon Flow", () => {
    const { getStateFromPath } = NodeModule.createRequire(
      NodeModule.createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
    )("@react-navigation/core") as {
      readonly getStateFromPath: typeof import("@react-navigation/native").getStateFromPath;
    };
    const url = "https://app.avalonflow.app/threads/unpaired-env/thread-1";
    const path = new URL(url).pathname;
    const screens = { Home: "", Thread: "threads/:environmentId?/:threadId?" };
    const initialRouteName = "Home";

    expect(shouldHandleAppLink(url, false)).toBe(true);
    expect(getStateFromPath(path, { initialRouteName, screens })?.routes.at(-1)).toMatchObject({
      name: "Thread",
      params: { environmentId: "unpaired-env", threadId: "thread-1" },
    });
    const registered = kinOnlyScreens(screens, allowed);
    const state = kinOnlyLinkState(
      getStateFromPath(path, { initialRouteName, screens: registered }),
      allowed,
    );
    expect(state).toEqual(home);
  });

  it.each([
    { label: "a thread", routes: [{ name: "Home" }, { name: "Thread" }] },
    { label: "a pull request", routes: [{ name: "PullRequest" }] },
    { label: "usage", routes: [{ name: "Settings" }, { name: "SettingsUsage" }] },
    { label: "the pushed chat list", routes: [{ name: "KinChats" }] },
    { label: "a path no screen has", routes: [{ name: "NotFound" }] },
    { label: "an empty state", routes: [] },
  ])("opens the chat list for a link to $label", ({ routes }) => {
    expect(kinOnlyLinkState({ routes }, allowed)).toEqual(home);
  });

  it("opens the chat list for a link nothing could parse", () => {
    expect(kinOnlyLinkState(undefined, allowed)).toEqual(home);
  });

  it("marks a redirected link as Home alone, which resets the stack instead of pushing", () => {
    expect(isHomeLinkState(kinOnlyLinkState({ routes: [{ name: "Thread" }] }, allowed))).toBe(true);
    expect(isHomeLinkState({ routes: [{ name: "Home" }, { name: "KinChat" }] })).toBe(false);
    expect(isHomeLinkState(undefined)).toBe(false);
  });

  it.each([
    {
      label: "a Kin chat",
      routes: [{ name: "Home" }, { name: "KinChat", params: { chatId: "c" } }],
    },
    { label: "a setting this app has", routes: [{ name: "Settings" }, { name: "SettingsAbout" }] },
    { label: "pairing", routes: [{ name: "ConnectionsNew", params: { pairingUrl: "x" } }] },
  ])("keeps a link to $label", ({ routes }) => {
    const state = { routes };
    expect(kinOnlyLinkState(state, allowed)).toBe(state);
  });
});

describe("the Kin-only phone and Kin's web app", () => {
  // Web hides T3's coding settings by page path (`KIN_CODING_SETTINGS`); the phone keeps the
  // routes it names. A screen both name is one whose `linking` path is a hidden web page or under it.
  const read = (file: string) =>
    NodeFS.readFileSync(NodePath.join(__dirname, "../../..", file), "utf8");
  const hiddenOnWeb = [
    ...read("web/src/kin/kinNoCode.ts")
      .split("export const KIN_CODING_SETTINGS")[1]!
      .split("]);")[0]!
      .matchAll(/"(\/settings\/[^"]+)"/g),
  ].map((match) => match[1]!);
  const phonePaths = new Map(
    [
      ...read("mobile/src/Stack.tsx").matchAll(
        /^ {2}(\w+): createNativeStackScreen\(\{\n\s+screen: \w+,\n\s+linking: "([^"]+)"/gm,
      ),
    ].map((match) => [match[1]!, `/${match[2]!}`]),
  );

  it("reads both lists", () => {
    expect(hiddenOnWeb).toContain("/settings/scheduled-tasks");
    expect(phonePaths.get("SettingsAbout")).toBe("/settings/about");
  });

  it("keeps no settings screen on the phone that Kin's web app hides", () => {
    const keptButHidden = [...kinOnlyRouteNames([])].filter((route) => {
      const path = phonePaths.get(route);
      return (
        path !== undefined &&
        hiddenOnWeb.some((hidden) => path === hidden || path.startsWith(`${hidden}/`))
      );
    });
    expect(keptButHidden).toEqual([]);
  });
});
