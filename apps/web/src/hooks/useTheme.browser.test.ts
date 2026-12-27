import { describe, expect, it, vi } from "vite-plus/test";

class FakeMediaQueryList extends EventTarget {
  constructor(public matches: boolean) {
    super();
  }
  media = "(prefers-color-scheme: dark)";
  flip(matches: boolean) {
    this.matches = matches;
    this.dispatchEvent(new Event("change"));
  }
}

const realMatchMedia = window.matchMedia;

async function loadThemeModuleWithSystemDark(systemDark: boolean) {
  localStorage.clear();
  document.documentElement.classList.remove("dark");
  const mq = new FakeMediaQueryList(systemDark);
  window.matchMedia = ((query: string) =>
    query === mq.media ? mq : realMatchMedia.call(window, query)) as typeof window.matchMedia;
  vi.resetModules();
  const theme = await import("./useTheme");
  return {
    mq,
    theme,
    [Symbol.dispose]: () => {
      window.matchMedia = realMatchMedia;
    },
  };
}

describe("system appearance before the first subscriber", () => {
  it.each([
    { from: true, to: false, appearance: "light" },
    { from: false, to: true, appearance: "dark" },
  ] as const)(
    "a change before the first subscription is applied once it subscribes ($appearance)",
    async ({ from, to, appearance }) => {
      using system = await loadThemeModuleWithSystemDark(from);
      const { mq, theme } = system;
      expect(document.documentElement.classList.contains("dark")).toBe(from);

      mq.flip(to);
      const unsubscribe = theme.subscribeRenderedAppearance(() => {});

      expect(document.documentElement.classList.contains("dark")).toBe(to);
      expect(theme.getRenderedAppearance()).toBe(appearance);
      unsubscribe();
    },
  );

  it("tells a listener that read the appearance before subscribing about the change", async () => {
    using system = await loadThemeModuleWithSystemDark(true);
    const { mq, theme } = system;
    expect(theme.getRenderedAppearance()).toBe("dark");

    mq.flip(false);
    const seen = theme.getRenderedAppearance();
    const listener = vi.fn();
    const unsubscribe = theme.subscribeRenderedAppearance(listener);

    expect(seen).toBe("dark");
    expect(theme.getRenderedAppearance()).toBe("light");
    expect(listener).toHaveBeenCalled();
    unsubscribe();
  });
});
