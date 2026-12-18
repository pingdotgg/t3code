import { describe, expect, it } from "vite-plus/test";

import { inspectThemeRoleFromUtilitiesAtElement } from "./themeInspector";

function mount(html: string) {
  const host = document.createElement("div");
  host.innerHTML = html;
  document.body.append(host);
  const target = host.querySelector("[data-target]");
  if (!target) throw new Error("No target element");
  return { target, [Symbol.dispose]: () => host.remove() };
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
