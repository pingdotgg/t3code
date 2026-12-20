import { describe, expect, it } from "vite-plus/test";

import { getThemeColorVariable, type ThemeColorRole } from "../../themePalette";
import {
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

  it.each([
    { label: "standalone", parentStyle: "" },
    {
      label: "with inherited text",
      parentStyle: `color: var(${getThemeColorVariable("text")})`,
    },
    {
      label: "with themed parent background",
      parentStyle: `background-color: var(${getThemeColorVariable("sidebar")})`,
    },
  ])("detects color-mix baseline cancellation $label", ({ parentStyle }) => {
    using vars = setRootThemeVars({
      canvas: "#00fda6",
      chrome: "#02ffa8",
      sidebar: "rgb(20, 30, 40)",
      text: "rgb(80, 90, 100)",
    });
    const mix = `background-color: color-mix(in srgb, var(${getThemeColorVariable("canvas")}) 50%, var(${getThemeColorVariable("chrome")}))`;
    using dom = mount(`<div style="${parentStyle}"><div data-target style="${mix}"></div></div>`);
    expect(inspectThemeRoleAtElement(dom.target)).toEqual({
      element: dom.target,
      role: "canvas",
    });
    expect(document.documentElement.style.cssText).toBe(vars.cssText);
  });
});
