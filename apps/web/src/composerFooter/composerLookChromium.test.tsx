import { GTProvider } from "gt-react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

// The jsdom test environment cannot load this repo's test setup (it imports
// `node:sea`), so the DOM is installed by hand before React and Base UI load.
await vi.hoisted(async () => {
  // @ts-expect-error jsdom ships no type declarations and this repo has no @types/jsdom.
  const { JSDOM } = await import("jsdom");
  const { window } = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const source = window as unknown as Record<string, unknown>;
  // Node's own event classes cannot be dispatched on jsdom nodes.
  const replaced = new Set(["navigator", "Event", "CustomEvent", "EventTarget"]);
  for (const key of Object.getOwnPropertyNames(window)) {
    if (replaced.has(key) || !(key in globalThis)) {
      Object.defineProperty(globalThis, key, { configurable: true, value: source[key] });
    }
  }
  Object.defineProperty(globalThis, "window", { configurable: true, value: window });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
});

vi.mock("../product/productFlags", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../product/productFlags")>()),
  productSurface: () => "cue",
}));
// jsdom has no layout, so the footer's fold state is set per case; the
// measurement that picks it in the app is covered in CueComposerFooter.test.
const fold = vi.hoisted(() => ({ hiddenCount: 0, iconOnlyCount: 0 }));
vi.mock("../components/composerFooterLayout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../components/composerFooterLayout")>()),
  resolveRestingComposerControlsLayout: () => ({ ...fold, visible: true }),
}));

import * as NodeOS from "node:os";
import * as NodeURL from "node:url";

import tailwindcss from "@tailwindcss/vite";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { chromium, type Browser, type Page } from "playwright-core";
import { createServer } from "vite-plus";

import type { DraftId } from "../composerDraftStore";
import type { ThemeAppearance, ThemeDefinition } from "../themePalette";

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { resolveRuntimeModeOption, runtimeModeOptions } =
  await import("../components/chat/runtimeModeConfig");
const { deriveProviderInstanceEntries } = await import("../providerInstances");
const { describeComposerEffort } = await import("../components/chat/ComposerModelEffort");
const { ComposerFooterModelPicker } = await import("./ComposerFooterModelPicker");
const { CueComposerFooter } = await import("./CueComposerFooter");
const { COMPOSER_CARD_CLASS, composerSendButtonClass } = await import("./composerLookStyles");
const { CONTEXT_ROW_ICON_BUTTON_CLASS } = await import("../composerContextRow/contextRowStyles");
const {
  EMBER_THEME,
  GROVE_THEME,
  IRIS_THEME,
  OCEAN_THEME,
  T3_CHAT_THEME,
  CUE_THEME,
  getThemeColorVariable,
  getThemeColorsForMode,
  getThemeModes,
  themeColorToHex,
} = await import("../themePalette");

const WEB_ROOT = NodeURL.fileURLToPath(new URL("../..", import.meta.url));
const CLAUDE = ProviderInstanceId.make("claudeAgent");
const OPUS = "claude-opus-5-5";

function select(id: string, options: ReadonlyArray<{ id: string; label: string }>) {
  return {
    id,
    label: id,
    type: "select",
    options: [...options],
    currentValue: options.at(-1)!.id,
  } as ProviderOptionDescriptor;
}

const claudeEntry = deriveProviderInstanceEntries([
  {
    instanceId: CLAUDE,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-06T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  } as ServerProvider,
])[0]!;

/** Effort and context, which upstream's model trigger shows after the model name. */
const TRAITS = {
  provider: ProviderDriverKind.make("claudeAgent"),
  instanceId: CLAUDE,
  draftId: "draft-composer-look" as DraftId,
  model: OPUS,
  models: [
    {
      slug: OPUS,
      name: "Claude Opus 5.5",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          select("effort", [
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
          ]),
          select("contextWindow", [
            { id: "200k", label: "200k" },
            { id: "1m", label: "1M" },
          ]),
        ],
      },
    },
  ],
  modelOptions: undefined,
  promptUltrathink: "none" as const,
  onPromptEdit: () => undefined,
};

/**
 * The footer as `ChatComposer.tsx` mounts it in the expanded composer,
 * including the class upstream gives its model picker there, inside V1's
 * card, with the send button and a context row icon.
 */
function ComposerUnderTest(props: { attach: boolean }) {
  return (
    <div data-composer-card className={COMPOSER_CARD_CLASS}>
      <CueComposerFooter
        attach={props.attach ? { input: null, open: () => undefined } : null}
        modelPicker={
          <ComposerFooterModelPicker
            environmentId={null}
            compact={false}
            isComposerOwned
            activeInstanceId={CLAUDE}
            model={OPUS}
            lockedProvider={null}
            instanceEntries={[claudeEntry]}
            modelOptionsByInstance={new Map([[CLAUDE, [{ slug: OPUS, name: "Claude Opus 5.5" }]]])}
            size="sm"
            triggerClassName="group/model-trigger data-popup-open:bg-accent data-popup-open:text-foreground min-w-13"
            triggerSuffix={describeComposerEffort(TRAITS, "label", "sm").suffix}
            onInstanceModelChange={() => undefined}
          />
        }
        providerUnavailableControl={null}
        runtimeMode="full-access"
        runtimeModeOptions={runtimeModeOptions.map((mode) => resolveRuntimeModeOption(mode))}
        onRuntimeModeChange={() => undefined}
        primaryActions={
          <>
            <button type="button" data-send="ready" className={composerSendButtonClass(true)} />
            <button type="button" data-send="idle" className={composerSendButtonClass(false)} />
          </>
        }
      />
      <button type="button" data-context-row-icon className={CONTEXT_ROW_ICON_BUTTON_CLASS} />
    </div>
  );
}

async function renderMarkup(props: { attach: boolean }): Promise<string> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <GTProvider locale="en" translations={{}}>
        <ComposerUnderTest {...props} />
      </GTProvider>,
    );
  });
  const html = container.innerHTML;
  await act(async () => root.unmount());
  container.remove();
  return html;
}

/** The app stylesheet, compiled by the app's Tailwind plugin over the app's sources. */
async function compileAppCss(): Promise<string> {
  const server = await createServer({
    configFile: false,
    root: WEB_ROOT,
    logLevel: "silent",
    appType: "custom",
    // Off the app's own cache, which the dev server uses.
    cacheDir: `${NodeOS.tmpdir()}/cue-composer-look-vite`,
    plugins: [tailwindcss()],
    // No HMR socket: it would take Vite's fixed port, which parallel tests share.
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  });
  try {
    const module = await server.ssrLoadModule("/src/index.css?inline");
    return module.default as string;
  } finally {
    await server.close();
  }
}

/** Prefers the installed Chrome, then Playwright's Chromium. */
async function launchBrowser(): Promise<Browser | null> {
  for (const channel of ["chrome", undefined]) {
    try {
      return await chromium.launch({ headless: true, ...(channel ? { channel } : {}) });
    } catch {
      // Try the next browser.
    }
  }
  return null;
}

/** The page as the app paints it: the theme's palette on the root, the composer in a lane. */
function documentHtml(input: {
  css: string;
  markup: string;
  theme: ThemeDefinition;
  appearance: ThemeAppearance;
  width: number;
  glassOpacity?: number;
}): string {
  const colors = getThemeColorsForMode(input.theme, input.appearance)!;
  const variables = Object.entries(colors)
    .map(([role, value]) => `${getThemeColorVariable(role as keyof typeof colors)}:${value}`)
    .join(";");
  const glassVariables =
    input.glassOpacity === undefined
      ? ""
      : `;--glass-opacity:${input.glassOpacity}%${input.glassOpacity === 100 ? ";--glass-blur:0px" : ""}`;
  const dark = input.appearance === "dark" ? "dark" : "";
  return `<!doctype html><html data-theme-id="${input.theme.id}" class="${dark}" style="${variables}${glassVariables}"><head><style>${input.css}</style></head><body class="bg-background"><div style="width:${input.width}px">${input.markup}</div></body></html>`;
}

interface SeparatorGap {
  readonly between: string;
  readonly left: number;
  readonly right: number;
}

/**
 * Runs in the page: each shown separator's gap to the nearest visible content
 * (text or icon) on either side, clipped as the row clips it, and whether any
 * content runs past the row's end.
 */
function measureSeparatorGaps(): { gaps: SeparatorGap[]; overflows: boolean } {
  const row = document.querySelector('[data-chat-composer-controls="left"]')!;
  const rowBox = row.getBoundingClientRect();
  const shown = (element: Element) => element.checkVisibility({ visibilityProperty: true });
  const clipped = (rect: DOMRect, node: Node) => {
    let { left, right } = rect;
    for (let element = node.parentElement; element && element !== row;) {
      if (getComputedStyle(element).overflowX !== "visible") {
        const box = element.getBoundingClientRect();
        left = Math.max(left, box.left);
        right = Math.min(right, box.right);
      }
      element = element.parentElement;
    }
    return { left, right };
  };
  type Mark = { separator: boolean; name: string; left: number; right: number };
  const marks: Mark[] = [];
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === Node.TEXT_NODE) {
      const parent = node.parentElement!;
      if (!node.textContent!.trim() || !shown(parent) || parent.closest("svg")) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const box = clipped(range.getBoundingClientRect(), node);
      if (box.right > box.left) marks.push({ separator: false, name: node.textContent!, ...box });
    } else if ((node as Element).matches("[data-composer-footer-separator]")) {
      if (!shown(node as Element)) continue;
      const box = (node as Element).getBoundingClientRect();
      marks.push({ separator: true, name: "|", left: box.left, right: box.right });
    } else if ((node as Element).matches("svg") && shown(node as Element)) {
      const box = clipped((node as Element).getBoundingClientRect(), node);
      if (box.right > box.left) marks.push({ separator: false, name: "icon", ...box });
    }
  }
  const gaps = marks.flatMap((mark, index) => {
    if (!mark.separator) return [];
    const before = marks.slice(0, index).toReversed();
    const leftEnd = before.findIndex((candidate) => candidate.separator);
    const left = before.slice(0, leftEnd === -1 ? undefined : leftEnd);
    const after = marks.slice(index + 1);
    const rightEnd = after.findIndex((candidate) => candidate.separator);
    const right = after.slice(0, rightEnd === -1 ? undefined : rightEnd);
    return [
      {
        between: `${left[0]?.name ?? "nothing"} | ${right[0]?.name ?? "nothing"}`,
        left: mark.left - Math.max(...left.map((candidate) => candidate.right)),
        right: Math.min(...right.map((candidate) => candidate.left)) - mark.right,
      },
    ];
  });
  return { gaps, overflows: marks.some((mark) => mark.right > rowBox.right + 0.5) };
}

/** Runs in the page: the composer's colors as painted, `r,g,b,a` from 0 to 255. */
function measureComposerColors() {
  const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
  const paint = (color: string) => {
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    return Array.from(context.getImageData(0, 0, 1, 1).data);
  };
  const style = (selector: string) => getComputedStyle(document.querySelector(selector)!);
  return {
    background: paint(getComputedStyle(document.body).backgroundColor),
    card: paint(style("[data-composer-card]").backgroundColor),
    cardBackdropFilter: style("[data-composer-card]").backdropFilter,
    cardShadow: style("[data-composer-card]").boxShadow,
    muted: paint(style("[data-composer-footer-access]").color),
    rowIcon: paint(style("[data-context-row-icon]").color),
    separator: paint(style("[data-composer-footer-separator]").backgroundColor),
    send: paint(style('[data-send="ready"]').backgroundColor),
    sendIdle: paint(style('[data-send="idle"]').backgroundColor),
    sendForeground: paint(style('[data-send="ready"]').color),
    sendShadow: style('[data-send="ready"]').boxShadow,
    sendIdleOpacity: style('[data-send="idle"]').opacity,
  };
}

type Rgba = ReadonlyArray<number>;
/** `top` painted over an opaque `bottom`. */
const over = (top: Rgba, bottom: Rgba) =>
  [0, 1, 2].map((index) => (top[index]! * top[3]! + bottom[index]! * (255 - top[3]!)) / 255);
const luminance = (rgb: Rgba) => {
  const [r, g, b] = rgb.map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: Rgba, b: Rgba) => {
  const [high, low] = [luminance(a), luminance(b)].toSorted((x, y) => y - x);
  return (high! + 0.05) / (low! + 0.05);
};

const browser = await launchBrowser();
let css = "";

beforeAll(async () => {
  if (browser) css = await compileAppCss();
}, 120_000);

afterAll(async () => {
  await browser?.close();
});

/** The fold states the footer goes through as its row narrows, at a width each one fits. */
const FOLDS = [
  { name: "all shown", hiddenCount: 0, iconOnlyCount: 0, width: 900 },
  { name: "access as a lock", hiddenCount: 0, iconOnlyCount: 1, width: 620 },
  { name: "access folded into …", hiddenCount: 1, iconOnlyCount: 0, width: 520 },
];

describe.skipIf(browser === null)("composer footer separators (real layout in Chromium)", () => {
  let page: Page;

  beforeAll(async () => {
    page = await browser!.newPage({ viewport: { width: 1000, height: 300 } });
  });

  afterAll(async () => {
    await page?.close();
  });

  it("puts the same gap on both sides of every separator, at every width and fold", async () => {
    for (const attach of [true, false]) {
      for (const state of FOLDS) {
        fold.hiddenCount = state.hiddenCount;
        fold.iconOnlyCount = state.iconOnlyCount;
        const markup = await renderMarkup({ attach });
        await page.setContent(
          documentHtml({
            css,
            markup,
            theme: CUE_THEME,
            appearance: "light",
            width: state.width,
          }),
        );
        const { gaps, overflows } = await page.evaluate(measureSeparatorGaps);
        const where = `${state.name} at ${state.width}px, attach ${attach}`;
        expect(overflows, `the row overflows: ${where}`).toBe(false);
        expect(gaps.length, where).toBeGreaterThan(0);
        for (const gap of gaps) {
          const label = `${gap.between} (${gap.left}px / ${gap.right}px), ${where}`;
          expect(gap.left, label).toBeGreaterThan(0);
          expect(Math.abs(gap.left - gap.right), label).toBeLessThanOrEqual(0.5);
          // V1's spacing: the row's 2px gap and the 8px to the neighbour's content.
          expect(Math.abs(gap.left - 10), label).toBeLessThanOrEqual(0.5);
        }
      }
    }
  }, 60_000);
});

describe.skipIf(browser === null)("composer colors follow the theme", () => {
  let page: Page;

  beforeAll(async () => {
    fold.hiddenCount = 0;
    fold.iconOnlyCount = 0;
    page = await browser!.newPage({ viewport: { width: 1000, height: 300 } });
  });

  afterAll(async () => {
    await page?.close();
  });

  const rgbaOf = (value: string, alpha = 255): number[] => {
    const hex = themeColorToHex(value)!;
    return [
      Number.parseInt(hex.slice(1, 3), 16),
      Number.parseInt(hex.slice(3, 5), 16),
      Number.parseInt(hex.slice(5, 7), 16),
      alpha,
    ];
  };

  /** Within one 8-bit channel step for OKLCH-to-sRGB / alpha rounding. */
  const expectRgbaClose = (actual: ReadonlyArray<number>, expected: ReadonlyArray<number>) => {
    expect(actual).toHaveLength(expected.length);
    for (let index = 0; index < expected.length; index++) {
      expect(Math.abs(actual[index]! - expected[index]!)).toBeLessThanOrEqual(1);
    }
  };

  async function colorsIn(
    theme: ThemeDefinition,
    appearance: ThemeAppearance,
    glassOpacity?: number,
  ) {
    const markup = await renderMarkup({ attach: true });
    await page.setContent(
      documentHtml({
        css,
        markup,
        theme,
        appearance,
        width: 900,
        ...(glassOpacity === undefined ? {} : { glassOpacity }),
      }),
    );
    return page.evaluate(measureComposerColors);
  }

  it("keeps Cue's palette colors in the composer", async () => {
    const cueDark = getThemeColorsForMode(CUE_THEME, "dark")!;
    const dark = await colorsIn(CUE_THEME, "dark");
    expectRgbaClose(dark.card, rgbaOf("#282a31", Math.round(0.8 * 255)));
    expect(dark.cardBackdropFilter).toContain("blur(16px)");
    expect(dark.cardBackdropFilter).toContain("saturate(1.08)");
    expect(dark.cardShadow).toContain("rgba(9, 9, 9, 0.08) 0px 4px 14.4px 0px");
    expect(dark.cardShadow).toContain("inset");
    expectRgbaClose(dark.muted, rgbaOf(cueDark.mutedForeground));
    expectRgbaClose(dark.rowIcon, rgbaOf(cueDark.mutedForeground));
    expectRgbaClose(dark.send, rgbaOf(cueDark.messageAction));
    expectRgbaClose(dark.sendIdle, rgbaOf(cueDark.placeholder));
    expectRgbaClose(dark.sendForeground, rgbaOf(cueDark.messageActionForeground));
    expect(dark.sendShadow).toBe("none");

    const cueLight = getThemeColorsForMode(CUE_THEME, "light")!;
    const light = await colorsIn(CUE_THEME, "light");
    expectRgbaClose(light.card, rgbaOf("#fcfbf8", Math.round(0.8 * 255)));
    expect(light.cardBackdropFilter).toContain("blur(12px)");
    expect(light.cardBackdropFilter).toContain("saturate(1.14)");
    expect(light.cardShadow).toContain("inset");
    expect(light.cardShadow).toContain("rgba(27, 34, 30, 0.16) 0px 8px 24px -10px");
    expect(light.cardShadow).toContain("rgba(27, 34, 30, 0.06) 0px 0px 0px 1px");
    expectRgbaClose(light.send, rgbaOf(cueLight.messageAction));
    expectRgbaClose(light.sendIdle, rgbaOf(cueLight.placeholder));
    expectRgbaClose(light.sendForeground, rgbaOf(cueLight.messageActionForeground));
    expect(light.sendShadow).toBe("none");
  });

  it("follows --glass-opacity and disables blur at 100%", async () => {
    for (const appearance of ["light", "dark"] as const) {
      const surface = appearance === "dark" ? "#282a31" : "#fcfbf8";
      const glassy = await colorsIn(CUE_THEME, appearance, 40);
      expectRgbaClose(glassy.card, rgbaOf(surface, Math.round(0.4 * 255)));
      expect(glassy.cardBackdropFilter).toContain(
        appearance === "dark" ? "blur(16px)" : "blur(12px)",
      );

      const defaultGlass = await colorsIn(CUE_THEME, appearance, 80);
      expectRgbaClose(defaultGlass.card, rgbaOf(surface, Math.round(0.8 * 255)));

      const solid = await colorsIn(CUE_THEME, appearance, 100);
      expectRgbaClose(solid.card, rgbaOf(surface, 255));
      expect(solid.card[3]).toBe(255);
      expect(solid.cardBackdropFilter).toContain("blur(0px)");
    }
  });

  const themes = [CUE_THEME, T3_CHAT_THEME, GROVE_THEME, OCEAN_THEME, EMBER_THEME, IRIS_THEME];
  const cases = themes.flatMap((theme) =>
    getThemeModes(theme).map((appearance) => ({ theme, appearance })),
  );

  it.each(cases.map((entry) => [`${entry.theme.id} ${entry.appearance}`, entry] as const))(
    "reads well in %s",
    async (_, { theme, appearance }) => {
      const colors = await colorsIn(theme, appearance);
      expect(Math.abs(colors.card[3]! - Math.round(0.8 * 255))).toBeLessThanOrEqual(1);
      const card = over(colors.card, colors.background);
      // The card stands out from the chat in dark; in light its border does.
      if (appearance === "dark") {
        expect(contrast(card, colors.background.slice(0, 3))).toBeGreaterThan(1.05);
      }
      expect(contrast(over(colors.muted, card), card)).toBeGreaterThanOrEqual(3);
      expect(contrast(over(colors.separator, card), card)).toBeGreaterThan(1.15);
      // The send arrow reads on its button, and the idle button is clearly dimmer.
      expect(contrast(colors.sendForeground, colors.send)).toBeGreaterThanOrEqual(4.5);
      expect(colors.sendIdleOpacity).toBe("0.4");
    },
  );

  it("applies sidebar-matched frosted glass drop-up styling on bundled themes while leaving custom themes alone", async () => {
    const popupMarkup = `
      <div data-slot="popover-popup" data-side="top" class="dropdown-glass rounded-lg">
        <div data-slot="popover-viewport">
          <div data-model-picker-content="true">
            <div data-model-picker-sidebar="true" class="bg-muted/30"></div>
            <div data-model-picker-list="true" class="bg-muted/40"></div>
          </div>
          <div data-model-picker-effort class="bg-muted/40"></div>
        </div>
      </div>
    `;
    const measureGlass = () =>
      page.evaluate(() => {
        const popup = document.querySelector<HTMLElement>('[data-slot="popover-popup"]')!;
        const list = document.querySelector<HTMLElement>('[data-model-picker-list="true"]')!;
        const popupStyle = getComputedStyle(popup);
        const listStyle = getComputedStyle(list);
        const ctx = document
          .createElement("canvas")
          .getContext("2d", { willReadFrequently: true })!;
        const alpha = (color: string) => {
          ctx.clearRect(0, 0, 1, 1);
          ctx.fillStyle = color;
          ctx.fillRect(0, 0, 1, 1);
          return ctx.getImageData(0, 0, 1, 1).data[3]!;
        };
        return {
          popupAlpha: alpha(popupStyle.backgroundColor),
          listAlpha: alpha(listStyle.backgroundColor),
          backdropFilter: popupStyle.backdropFilter,
          borderRadius: popupStyle.borderRadius,
          translate: popupStyle.translate,
        };
      });

    for (const theme of [CUE_THEME, GROVE_THEME, T3_CHAT_THEME]) {
      await page.setContent(
        documentHtml({
          css,
          markup: popupMarkup,
          theme,
          appearance: "dark",
          width: 900,
        }),
      );
      const glass = await measureGlass();
      // Matches sidebar vibrancy at default 80% --glass-opacity: 34% tint (~87/255).
      expect(glass.popupAlpha).toBeGreaterThanOrEqual(80);
      expect(glass.popupAlpha).toBeLessThanOrEqual(94);
      expect(glass.listAlpha).toBe(0);
      expect(glass.backdropFilter).toContain("blur(28px)");
      expect(glass.backdropFilter).toContain("saturate(1.6)");
      expect(glass.borderRadius).toBe(theme.id === CUE_THEME.id ? "20px" : "16px");
      expect(glass.translate).toBe("0px -4px");
    }

    // Scales down smoothly with the Glass Opacity slider (17% tint at 40% slider -> ~43/255).
    await page.setContent(
      documentHtml({
        css,
        markup: popupMarkup,
        theme: CUE_THEME,
        appearance: "dark",
        width: 900,
        glassOpacity: 40,
      }),
    );
    const lowGlass = await measureGlass();
    expect(lowGlass.popupAlpha).toBeGreaterThanOrEqual(38);
    expect(lowGlass.popupAlpha).toBeLessThanOrEqual(50);

    // Custom user themes opt out via data-theme-custom="true" so authors keep full control.
    await page.setContent(
      documentHtml({
        css,
        markup: popupMarkup,
        theme: GROVE_THEME,
        appearance: "dark",
        width: 900,
      }).replace("<html ", '<html data-theme-custom="true" '),
    );
    const custom = await measureGlass();
    expect(custom.borderRadius).not.toBe("16px");
    expect(custom.translate).toBe("none");

    await page.setContent(
      documentHtml({
        css,
        markup: popupMarkup,
        theme: CUE_THEME,
        appearance: "dark",
        width: 900,
        glassOpacity: 100,
      }).replace("<html ", '<html data-glass-solid="true" '),
    );
    const solid = await measureGlass();
    expect(solid.popupAlpha).toBe(255);
    expect(solid.backdropFilter).toBe("none");
  });
});
