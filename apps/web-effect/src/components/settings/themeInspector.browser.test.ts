import { afterEach, expect, it } from "vite-plus/test";

import {
  clearThemeInspectorHighlights,
  highlightThemeRoleUsage,
  inspectThemeRoleAtElement,
  inspectThemeRoleFromUtilitiesAtElement,
} from "./themeInspector.ts";

afterEach(() => {
  clearThemeInspectorHighlights();
  document.body.replaceChildren();
});

const mount = (html: string) => {
  const root = document.createElement("div");
  root.innerHTML = html;
  document.body.append(root);
  return root;
};

it("Inspect reads the color an element paints, leaving the theme editor alone, as apps/web", () => {
  const root = mount(
    '<div class="bg-card p-2"><span id="label">Label</span></div><div data-theme-editor-panel><p id="own" class="bg-card">Editor</p></div>',
  );
  const label = root.querySelector("#label");
  const own = root.querySelector("#own");
  if (label === null || own === null) throw new Error("missing fixture");
  expect(inspectThemeRoleAtElement(label)?.role).toBe("surface");
  expect(inspectThemeRoleAtElement(own)).toBeNull();
});

it("a color's spotlight marks every element it paints outside the editor, as apps/web", () => {
  mount(
    '<div class="h-4 w-4 bg-card"></div><div class="h-4 w-4 border border-border"></div><div data-theme-editor-panel><div class="h-4 w-4 bg-card"></div></div>',
  );
  expect(highlightThemeRoleUsage(["surface"])).toBe(1);
  expect(document.getElementById("theme-inspector-spotlight")).not.toBeNull();
  clearThemeInspectorHighlights();
  expect(document.getElementById("theme-inspector-spotlight")).toBeNull();
});

it("Inspect probes the theme colors for paint no utility names, as apps/web", () => {
  const root = mount(
    '<div id="swatch" style="width: 8px; height: 8px; background: var(--card)"></div>',
  );
  const swatch = root.querySelector("#swatch");
  if (swatch === null) throw new Error("missing fixture");
  expect(inspectThemeRoleAtElement(swatch)?.role).toBe("surface");
  expect(document.documentElement.dataset.themeId).toBeUndefined();
});

it("Inspect reads the state color a control paints and skips a ring without width (#52542)", () => {
  const root = mount(
    '<button id="on" data-state="checked" class="bg-muted data-[state=checked]:bg-primary"></button>' +
      '<div id="ringless" class="ring-ring border border-border"></div>',
  );
  const role = (id: string) => {
    const element = root.querySelector(`#${id}`);
    if (element === null) throw new Error(`missing #${id}`);
    return inspectThemeRoleFromUtilitiesAtElement(element)?.role;
  };
  expect(role("on")).toBe("messageAction");
  expect(role("ringless")).toBe("border");
});

it("Inspect reads switches and toggles by their state colors (#53375)", () => {
  const root = mount(
    '<button id="switch" data-checked="" class="data-checked:bg-primary data-unchecked:bg-input"></button>' +
      '<button id="toggle" class="bg-card not-data-pressed:bg-muted"></button>',
  );
  const role = (id: string) => {
    const element = root.querySelector(`#${id}`);
    if (element === null) throw new Error(`missing #${id}`);
    return inspectThemeRoleFromUtilitiesAtElement(element)?.role;
  };
  expect(role("switch")).toBe("messageAction");
  expect(role("toggle")).toBe("muted");
});

it.each([
  "bg-(--terminal-background)",
  "bg-(--chat-composer-glass-surface,var(--background))",
  "text-[var(--app-theme-accent,var(--color-blue-600))]",
])(
  "Inspect leaves %s to computed-style probing instead of an ancestor's role, as apps/web (#58477)",
  (utility) => {
    const root = mount(
      `<div class="border border-border"><div id="target" class="${utility}"></div></div>`,
    );
    const target = root.querySelector("#target");
    if (target === null) throw new Error("missing fixture");
    expect(inspectThemeRoleFromUtilitiesAtElement(target)).toBeNull();
  },
);

it("Inspect still reads theme roles past fixed colors, as apps/web (#58477)", () => {
  const root = mount(
    '<div class="bg-sidebar"><div id="target" class="bg-transparent text-white"></div></div>',
  );
  const target = root.querySelector("#target");
  if (target === null) throw new Error("missing fixture");
  expect(inspectThemeRoleFromUtilitiesAtElement(target)?.role).toBe("sidebar");
});
