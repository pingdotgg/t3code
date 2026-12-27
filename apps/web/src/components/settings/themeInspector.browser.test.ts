import { describe, expect, it } from "vite-plus/test";

import {
  getThemeColorVariable,
  PRIMARY_TEXT_VARIABLE,
  type ThemeColorRole,
} from "../../themePalette";
import {
  clearThemeInspectorHighlights,
  highlightThemeRoleUsage,
  inspectThemeRoleAtElement,
  inspectThemeRoleFromUtilitiesAtElement,
} from "./themeInspector";

function mount(html: string) {
  const host = document.createElement("div");
  host.innerHTML = html;
  document.body.append(host);
  const target = host.querySelector("[data-target]");
  if (!target) throw new Error("No target element");
  return { target, [Symbol.dispose]: () => host.remove() };
}

function setRootThemeVars(vars: Partial<Record<ThemeColorRole, string>>) {
  const root = document.documentElement;
  const entries = (Object.entries(vars) as Array<[ThemeColorRole, string]>).map(([role, value]) => {
    const name = getThemeColorVariable(role);
    const previousValue = root.style.getPropertyValue(name);
    const previousPriority = root.style.getPropertyPriority(name);
    root.style.setProperty(name, value);
    return { name, previousValue, previousPriority };
  });
  return {
    cssText: root.style.cssText,
    [Symbol.dispose]() {
      for (const { name, previousValue, previousPriority } of entries.toReversed()) {
        if (previousValue) root.style.setProperty(name, previousValue, previousPriority);
        else root.style.removeProperty(name);
      }
    },
  };
}

describe("inspectThemeRoleFromUtilitiesAtElement", () => {
  it.each([
    "bg-(--terminal-background)",
    "bg-(--chat-composer-glass-surface,var(--background))",
    "text-[var(--app-theme-accent,var(--color-blue-600))]",
  ])("leaves %s to computed-style probing instead of an ancestor's role", (utility) => {
    using dom = mount(
      `<div class="border border-border"><div data-target class="${utility}"></div></div>`,
    );
    expect(inspectThemeRoleFromUtilitiesAtElement(dom.target)).toBeNull();
  });

  it("still reads theme roles and skips fixed colors", () => {
    using dom = mount(
      `<div class="bg-sidebar"><div data-target class="bg-transparent text-white"></div></div>`,
    );
    expect(inspectThemeRoleFromUtilitiesAtElement(dom.target)?.role).toBe("sidebar");
  });

  it("evaluates bare, bracket, negated, and chained aria-* state variants", () => {
    const toggle = (attr: string) =>
      `<button data-target ${attr} class="bg-card aria-pressed:bg-accent/60 not-aria-pressed:text-muted-foreground aria-pressed:hover:bg-primary"></button>`;
    using pressed = mount(toggle('aria-pressed="true"'));
    expect(inspectThemeRoleFromUtilitiesAtElement(pressed.target)?.role).toBe("accentSurface");

    for (const attr of ['aria-pressed="false"', ""]) {
      using inactive = mount(
        `<button data-target ${attr} class="not-aria-pressed:bg-secondary aria-pressed:bg-accent/60"></button>`,
      );
      expect(inspectThemeRoleFromUtilitiesAtElement(inactive.target)?.role).toBe("secondary");
    }

    using currentPage = mount(
      `<a data-target aria-current="page" class="bg-card aria-[current=page]:bg-accent"></a>`,
    );
    expect(inspectThemeRoleFromUtilitiesAtElement(currentPage.target)?.role).toBe("accentSurface");
    using currentStep = mount(
      `<a data-target aria-current="step" class="bg-card aria-[current=page]:bg-accent"></a>`,
    );
    expect(inspectThemeRoleFromUtilitiesAtElement(currentStep.target)?.role).toBe("surface");

    using darkInvalid = mount(
      `<div class="dark"><input data-target aria-invalid="true" class="border-border dark:aria-invalid:border-destructive/64" /></div>`,
    );
    expect(inspectThemeRoleFromUtilitiesAtElement(darkInvalid.target)?.role).toBe("error");
    using lightInvalid = mount(
      `<input data-target aria-invalid="true" class="border-border dark:aria-invalid:border-destructive/64" />`,
    );
    expect(inspectThemeRoleFromUtilitiesAtElement(lightInvalid.target)?.role).toBe("border");

    using trailingHover = mount(
      `<button data-target aria-pressed="true" class="bg-sidebar aria-pressed:hover:bg-primary"></button>`,
    );
    expect(inspectThemeRoleFromUtilitiesAtElement(trailingHover.target)?.role).toBe("sidebar");
  });

  it("maps bg-code to codeBackground before border or input utilities", () => {
    using shell = mount(`<div data-target class="border border-border bg-code"></div>`);
    expect(inspectThemeRoleFromUtilitiesAtElement(shell.target)).toEqual({
      element: shell.target,
      role: "codeBackground",
    });

    using editor = mount(`<div data-target class="border border-input bg-code"></div>`);
    expect(inspectThemeRoleFromUtilitiesAtElement(editor.target)).toEqual({
      element: editor.target,
      role: "codeBackground",
    });
  });
});

describe("inspectThemeRoleAtElement", () => {
  it("resolves late roles, misses, and restores probed variables", () => {
    using vars = setRootThemeVars({ terminalScrollbarHover: "rgb(12, 34, 56)" });
    using hit = mount(
      `<div data-target style="background-color: var(${getThemeColorVariable("terminalScrollbarHover")})"></div>`,
    );
    expect(inspectThemeRoleAtElement(hit.target)).toEqual({
      element: hit.target,
      role: "terminalScrollbarHover",
    });
    expect(document.documentElement.style.cssText).toBe(vars.cssText);

    using miss = mount(`<div data-target style="background-color: rgb(90, 90, 90)"></div>`);
    expect(inspectThemeRoleAtElement(miss.target)).toBeNull();
    expect(document.documentElement.style.cssText).toBe(vars.cssText);
  });

  it("preserves lowest-index role and paint-kind precedence when multiple roles match", () => {
    using vars = setRootThemeVars({
      accent: "#01fea7",
      sidebarBorder: "rgb(10, 20, 30)",
      terminalBackground: "rgb(40, 50, 60)",
    });
    const accentVar = getThemeColorVariable("accent");
    const sidebarBorderVar = getThemeColorVariable("sidebarBorder");
    const terminalBgVar = getThemeColorVariable("terminalBackground");
    using dom = mount(
      `<div data-target style="border-top: 2px solid var(${terminalBgVar}); border-bottom: 2px solid var(${accentVar}); color: var(${sidebarBorderVar})"></div>`,
    );
    expect(inspectThemeRoleAtElement(dom.target)).toEqual({
      element: dom.target,
      role: "accent",
    });
    expect(document.documentElement.style.cssText).toBe(vars.cssText);
  });

  it("detects a color-mix that only the alternate probe color changes", () => {
    using vars = setRootThemeVars({
      canvas: "#00fda6",
      chrome: "#02ffa8",
    });
    const mix = `background-color: color-mix(in srgb, var(${getThemeColorVariable("canvas")}) 50%, var(${getThemeColorVariable("chrome")}))`;
    using dom = mount(`<div data-target style="${mix}"></div>`);
    expect(inspectThemeRoleAtElement(dom.target)).toEqual({
      element: dom.target,
      role: "canvas",
    });
    expect(document.documentElement.style.cssText).toBe(vars.cssText);
  });
});

describe("highlightThemeRoleUsage", () => {
  it("counts text in the color derived from the action role", () => {
    const root = document.documentElement;
    using _vars = setRootThemeVars({ messageAction: "#a3004c" });
    root.style.setProperty(PRIMARY_TEXT_VARIABLE, "#ef5b89");
    const cssText = root.style.cssText;
    using _dom = mount(
      `<span data-target style="color: var(${PRIMARY_TEXT_VARIABLE})">Open</span>`,
    );
    try {
      expect(highlightThemeRoleUsage(["messageAction"])).toBe(1);
      expect(highlightThemeRoleUsage(["accent"])).toBe(0);
      expect(root.style.cssText).toBe(cssText);
    } finally {
      clearThemeInspectorHighlights();
      root.style.removeProperty(PRIMARY_TEXT_VARIABLE);
    }
  });
});
