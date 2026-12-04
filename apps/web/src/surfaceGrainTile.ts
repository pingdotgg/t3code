// Raster re-runs the grain's SVG noise filter for every repainted tile of every grained surface.
// Drawing the SVG once into a bitmap at the device scale gives the same pixels (identical under
// GPU raster) for the cost of an image draw. Until the bitmap exists the SVG paints.
const GRAIN_REFERENCE = "var(--surface-grain)";

let grainRules: CSSStyleRule[] | null = null;
let tileSheet: CSSStyleSheet | null = null;
let tileScale = 0;
let wantedKey = "";
let writtenValue = GRAIN_REFERENCE;
const tileUrls = new Map<string, string>();

async function renderTile(source: string, scale: number): Promise<string | null> {
  const src = /^url\("(.+)"\)$/.exec(source)?.[1];
  const size = src ? Number(/viewBox='0 0 (\d+)/.exec(decodeURIComponent(src))?.[1]) : 0;
  if (!src || !size) return null;
  const image = new Image();
  image.src = src;
  await image.decode();
  const pixels = Math.round(size * scale);
  const canvas = document.createElement("canvas");
  canvas.width = pixels;
  canvas.height = pixels;
  canvas.getContext("2d")?.drawImage(image, 0, 0, pixels, pixels);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve));
  return blob && URL.createObjectURL(blob);
}

function findGrainRules() {
  const found: CSSStyleRule[] = [];
  const walk = (rules: CSSRuleList) => {
    for (const rule of rules) {
      // `.style` turns a rule's declarations into an editable copy and `.cssText` serializes the
      // whole rule, so check `styleMap` first when available.
      if (
        rule instanceof CSSStyleRule &&
        (rule.styleMap
          ? rule.styleMap.has("background-image")
          : rule.cssText.includes(GRAIN_REFERENCE)) &&
        rule.style.getPropertyValue("background-image").trim() === GRAIN_REFERENCE
      ) {
        found.push(rule);
      }
      if (rule instanceof CSSGroupingRule && rule.cssRules.length > 0) walk(rule.cssRules);
    }
  };
  for (const sheet of document.styleSheets) {
    try {
      walk(sheet.cssRules);
    } catch {
      // A cross-origin sheet cannot be read and holds no grain rules.
    }
  }
  return found;
}

// The grain rule's selector inside the same layer, media and nesting, so the copy matches where
// the rule does and wins over it by coming later. Null for a context that cannot be restated.
function overrideRule(rule: CSSStyleRule, value: string) {
  const priority = rule.style.getPropertyPriority("background-image") ? " !important" : "";
  let text = `background-image: ${value}${priority};`;
  for (let at: CSSRule | null = rule; at !== null; at = at.parentRule) {
    const prelude =
      at instanceof CSSStyleRule
        ? at.selectorText
        : at instanceof CSSMediaRule
          ? `@media ${at.media.mediaText}`
          : at instanceof CSSSupportsRule
            ? `@supports ${at.conditionText}`
            : at instanceof CSSLayerBlockRule && at.name !== ""
              ? `@layer ${at.name}`
              : null;
    if (prelude === null) return null;
    text = `${prelude} { ${text} }`;
  }
  return text;
}

// The tile goes in as a literal url(), not into --surface-grain: Chromium repaints the whole
// background of an element whose background-image comes through var() every time that element
// restyles, and a custom property change on <html> restyles them all. It goes into its own sheet:
// editing the app's sheet makes Chromium copy all of it and rebuild its rule set.
function writeGrainRules(value: string) {
  if (value === writtenValue) return;
  writtenValue = value;
  grainRules ??= findGrainRules();
  if (!tileSheet) {
    tileSheet = new CSSStyleSheet();
    // First among adopted sheets, so a theme's own sheet still overrides the grain.
    document.adoptedStyleSheets = [tileSheet, ...document.adoptedStyleSheets];
  }
  tileSheet.replaceSync(
    value === GRAIN_REFERENCE
      ? ""
      : grainRules.flatMap((rule) => overrideRule(rule, value) ?? []).join("\n"),
  );
}

function syncGrainTile() {
  const scale = window.devicePixelRatio;
  if (scale !== tileScale) {
    // A scale change (zoom, another display) needs new tiles; the SVG paints until then.
    for (const url of tileUrls.values()) URL.revokeObjectURL(url);
    tileUrls.clear();
    tileScale = scale;
    window
      .matchMedia(`(resolution: ${scale}dppx)`)
      .addEventListener("change", syncGrainTile, { once: true });
  }
  const source = getComputedStyle(document.documentElement)
    .getPropertyValue("--surface-grain")
    .trim();
  const key = `${scale} ${source}`;
  wantedKey = key;
  const ready = tileUrls.get(key);
  writeGrainRules(ready ? `url("${ready}")` : GRAIN_REFERENCE);
  if (ready) return;
  void renderTile(source, scale)
    .then((url) => {
      if (!url) return;
      if (scale !== tileScale) {
        URL.revokeObjectURL(url);
        return;
      }
      tileUrls.set(key, url);
      if (wantedKey === key) writeGrainRules(`url("${url}")`);
    })
    // A canvas the browser taints or cannot encode keeps the SVG grain.
    .catch(() => {});
}

export function startSurfaceGrainTiles() {
  // The theme decides which grain --surface-grain holds (t3-chat has its own).
  new MutationObserver(() => {
    if (tileScale) syncGrainTile();
  }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme-id"] });
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(syncGrainTile, { timeout: 2000 });
  } else {
    window.setTimeout(syncGrainTile, 0);
  }
}
