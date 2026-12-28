import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { NAVIGATION_TAB_LABELS } from "./navigation-tab-order";

const moduleRoot = NodePath.resolve(
  import.meta.dirname,
  "../../../../modules/t3-native-controls/android/src/main",
);
const source = NodeFS.readFileSync(
  NodePath.join(moduleRoot, "java/expo/modules/t3nativecontrols/T3WorkspaceNavigationModule.kt"),
  "utf8",
);

function functionBody(name: string) {
  const start = source.indexOf(`private fun ${name}(`);
  expect(start, `${name} exists in the Kotlin tab bar`).toBeGreaterThan(-1);
  const next = source.indexOf("\n  private ", start + 1);
  const end = next === -1 ? source.indexOf("private companion object", start) : next;
  return source.slice(start, end);
}

function branches(body: string, pattern: RegExp) {
  return new Map([...body.matchAll(pattern)].map((match) => [match[1]!, match[2]!] as const));
}

// The Android tab bar is native, so a tab without its own branch used to fall through to the
// Settings gear (Messaging and Bots both did).
const tabs = [...Object.keys(NAVIGATION_TAB_LABELS), "settings"];

describe("Android workspace tab bar", () => {
  const icons = branches(functionBody("tabIconPainter"), /"(\w+)" -> R\.drawable\.(\w+)/g);

  it.each(tabs)("%s has its own icon drawable", (tab) => {
    const drawable = icons.get(tab);
    expect(drawable, `no icon branch for the ${tab} tab`).toBeDefined();
    expect(NodeFS.existsSync(NodePath.join(moduleRoot, `res/drawable/${drawable}.xml`))).toBe(true);
  });

  it("gives every tab a different icon", () => {
    const used = tabs.map((tab) => icons.get(tab));
    expect(new Set(used).size).toBe(tabs.length);
  });

  it.each(Object.keys(NAVIGATION_TAB_LABELS))("%s has a native title fallback", (tab) => {
    const titles = branches(functionBody("tabTitle"), /"(\w+)" -> "([^"]+)"/g);
    expect(titles.has(tab), `no title branch for the ${tab} tab`).toBe(true);
  });
});
