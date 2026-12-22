import { getStandardThemeColors } from "@t3tools/shared/themeColors";
import {
  APP_THEME_VARIABLES,
  THEME_COLOR_ROLES,
  type ThemeColorRole,
} from "@t3tools/shared/themePalettes";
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

const withRootThemeVariables = (vars: Partial<Record<ThemeColorRole, string>>) => {
  const root = document.documentElement;
  const previousThemeId = root.dataset.themeId;
  root.dataset.themeId = "inspector-test";
  const colors = { ...getStandardThemeColors("light"), ...vars };
  for (const role of THEME_COLOR_ROLES) {
    root.style.setProperty(APP_THEME_VARIABLES[role], colors[role]);
  }
  return {
    cssText: root.style.cssText,
    [Symbol.dispose]() {
      for (const role of THEME_COLOR_ROLES) root.style.removeProperty(APP_THEME_VARIABLES[role]);
      if (previousThemeId === undefined) delete root.dataset.themeId;
      else root.dataset.themeId = previousThemeId;
    },
  };
};

const mountTarget = (html: string) => {
  const target = mount(html).querySelector("#target");
  if (target === null) throw new Error("missing fixture");
  return target;
};

it("Inspect resolves late roles, misses, and restores probed variables, as apps/web (#60858)", () => {
  using vars = withRootThemeVariables({ terminalScrollbarHover: "rgb(12, 34, 56)" });
  const hit = mountTarget(
    `<div id="target" style="width: 8px; height: 8px; background-color: var(${APP_THEME_VARIABLES.terminalScrollbarHover})"></div>`,
  );
  expect(inspectThemeRoleAtElement(hit)).toEqual({ element: hit, role: "terminalScrollbarHover" });
  expect(document.documentElement.style.cssText).toBe(vars.cssText);

  document.body.replaceChildren();
  // Body text and background follow the theme here, so a miss needs ancestors with fixed colors.
  const bodyStyle = document.body.getAttribute("style");
  document.body.setAttribute("style", "color: rgb(0, 0, 0); background: none");
  try {
    const miss = mountTarget(
      '<div id="target" style="width: 8px; height: 8px; background-color: rgb(90, 90, 90)"></div>',
    );
    expect(inspectThemeRoleAtElement(miss)).toBeNull();
    expect(document.documentElement.style.cssText).toBe(vars.cssText);
  } finally {
    if (bodyStyle === null) document.body.removeAttribute("style");
    else document.body.setAttribute("style", bodyStyle);
  }
});

it("Inspect keeps the earliest role and paint kind when several roles match, as apps/web (#60858)", () => {
  using vars = withRootThemeVariables({
    accent: "#01fea7",
    sidebarBorder: "rgb(10, 20, 30)",
    terminalBackground: "rgb(40, 50, 60)",
  });
  const target = mountTarget(
    `<div id="target" style="border-top: 2px solid var(${APP_THEME_VARIABLES.terminalBackground}); border-bottom: 2px solid var(${APP_THEME_VARIABLES.accent}); color: var(${APP_THEME_VARIABLES.sidebarBorder})"></div>`,
  );
  expect(inspectThemeRoleAtElement(target)).toEqual({ element: target, role: "accent" });
  expect(document.documentElement.style.cssText).toBe(vars.cssText);
});

it("Inspect finds a color-mix only the alternate probe color changes, as apps/web (#60858)", () => {
  using vars = withRootThemeVariables({ canvas: "#00fda6", chrome: "#02ffa8" });
  const target = mountTarget(
    `<div id="target" style="width: 8px; height: 8px; background-color: color-mix(in srgb, var(${APP_THEME_VARIABLES.canvas}) 50%, var(${APP_THEME_VARIABLES.chrome}))"></div>`,
  );
  expect(inspectThemeRoleAtElement(target)).toEqual({ element: target, role: "canvas" });
  expect(document.documentElement.style.cssText).toBe(vars.cssText);
});

it("Inspect reads bare, bracket, negated and chained aria-* state colors, as apps/web (#62028)", () => {
  const root = mount(
    '<button id="pressed" aria-pressed="true" class="bg-card aria-pressed:bg-accent/60 not-aria-pressed:text-muted-foreground aria-pressed:hover:bg-primary"></button>' +
      '<button id="unpressed" aria-pressed="false" class="not-aria-pressed:bg-secondary aria-pressed:bg-accent/60"></button>' +
      '<button id="plain" class="not-aria-pressed:bg-secondary aria-pressed:bg-accent/60"></button>' +
      '<a id="page" aria-current="page" class="bg-card aria-[current=page]:bg-accent"></a>' +
      '<a id="step" aria-current="step" class="bg-card aria-[current=page]:bg-accent"></a>' +
      '<div class="dark"><input id="dark-invalid" aria-invalid="true" class="border-border dark:aria-invalid:border-destructive/64" /></div>' +
      '<input id="light-invalid" aria-invalid="true" class="border-border dark:aria-invalid:border-destructive/64" />' +
      '<button id="hover" aria-pressed="true" class="bg-sidebar aria-pressed:hover:bg-primary"></button>',
  );
  const role = (id: string) => {
    const element = root.querySelector(`#${id}`);
    if (element === null) throw new Error(`missing #${id}`);
    return inspectThemeRoleFromUtilitiesAtElement(element)?.role;
  };
  expect(role("pressed")).toBe("accentSurface");
  expect(role("unpressed")).toBe("secondary");
  expect(role("plain")).toBe("secondary");
  expect(role("page")).toBe("accentSurface");
  expect(role("step")).toBe("surface");
  expect(role("dark-invalid")).toBe("error");
  expect(role("light-invalid")).toBe("border");
  expect(role("hover")).toBe("sidebar");
});

it("Inspect maps bg-code to the code background before border or input, as apps/web (#62108)", () => {
  const root = mount(
    '<div id="shell" class="border border-border bg-code"></div>' +
      '<div id="editor" class="border border-input bg-code"></div>',
  );
  for (const id of ["shell", "editor"]) {
    const element = root.querySelector(`#${id}`);
    if (element === null) throw new Error(`missing #${id}`);
    expect(inspectThemeRoleFromUtilitiesAtElement(element)?.role).toBe("codeBackground");
  }
});
