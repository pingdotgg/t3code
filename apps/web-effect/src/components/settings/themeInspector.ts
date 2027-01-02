// Port of apps/web/src/components/settings/themeInspector.ts: the theme editor's usage spotlight
// and Inspect hit-testing. They read computed paint, so they run inside Mounts.
import {
  APP_THEME_VARIABLES,
  THEME_COLOR_ROLES,
  type ThemeColorRole,
} from "@t3tools/shared/themePalettes";
import { getStandardThemeColors } from "@t3tools/shared/themeColors";

export type ThemePaintKind = "background" | "border" | "foreground";

export type ThemePaintSnapshot = Readonly<Record<ThemePaintKind, string>>;
export type ThemeElementInspection = Readonly<{
  element: Element;
  role: ThemeColorRole;
}>;

const THEME_PAINT_KIND_ORDER: ReadonlyArray<ThemePaintKind> = [
  "background",
  "border",
  "foreground",
];

const THEME_INSPECTOR_MATCH_ATTRIBUTE = "data-theme-inspector-match";

const THEME_TOKEN_PROBE_ATTRIBUTE = "data-theme-token-probe";
const THEME_TOKEN_PROBE_THEME_ID = "__probe";
const THEME_TOKEN_PROBE_COLOR = "#01fea7";
const THEME_TOKEN_ALTERNATE_PROBE_COLOR = "#fe01a7";
const THEME_SPOTLIGHT_ID = "theme-inspector-spotlight";
const THEME_SPOTLIGHT_MASK_ID = "theme-inspector-spotlight-mask";
const THEME_SPOTLIGHT_GLOW_ID = "theme-inspector-spotlight-glow";
const THEME_HOVER_ID = "theme-inspector-hover";
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

const THEME_UTILITY_ROLES: Readonly<Partial<Record<string, ThemeColorRole>>> = {
  background: "canvas",
  foreground: "text",
  card: "surface",
  "card-foreground": "text",
  popover: "surfaceOverlay",
  "popover-foreground": "text",
  "surface-raised": "surfaceRaised",
  code: "codeBackground",
  primary: "messageAction",
  "primary-foreground": "messageActionForeground",
  secondary: "secondary",
  "secondary-foreground": "secondaryForeground",
  muted: "muted",
  "muted-foreground": "mutedForeground",
  placeholder: "placeholder",
  "secondary-label": "secondaryLabel",
  "icon-muted": "iconMuted",
  accent: "accentSurface",
  "accent-foreground": "accentSurfaceForeground",
  destructive: "error",
  "destructive-foreground": "errorForeground",
  error: "error",
  "error-foreground": "errorForeground",
  "error-surface": "errorSurface",
  warning: "warning",
  "warning-foreground": "warningForeground",
  "warning-surface": "warningSurface",
  update: "update",
  "update-foreground": "updateForeground",
  "update-surface": "updateSurface",
  message: "messageSurface",
  "message-foreground": "messageForeground",
  "message-action": "messageAction",
  "message-action-foreground": "messageActionForeground",
  "message-action-hover": "messageActionHover",
  sidebar: "sidebar",
  "sidebar-foreground": "sidebarForeground",
  "sidebar-muted-foreground": "sidebarMutedForeground",
  "sidebar-control-surface": "sidebarControlSurface",
  "sidebar-row-hover": "sidebarRowHover",
  "sidebar-row-active": "sidebarRowActive",
  "sidebar-row-selected": "sidebarRowSelected",
  "sidebar-border": "sidebarBorder",
  border: "border",
  input: "input",
  ring: "focus",
};

const THEME_UTILITY_PREFIXES: Readonly<Record<ThemePaintKind, ReadonlyArray<string>>> = {
  background: ["bg-"],
  border: ["border-", "outline-", "ring-"],
  foreground: ["text-", "caret-", "fill-", "stroke-"],
};

function clearThemeInspectorAttribute(attribute: string): void {
  document
    .querySelectorAll(`[${attribute}]`)
    .forEach((element) => element.removeAttribute(attribute));
}

export function clearThemeInspectorHighlights(): void {
  clearThemeInspectorAttribute(THEME_INSPECTOR_MATCH_ATTRIBUTE);
  document.getElementById(THEME_SPOTLIGHT_ID)?.remove();
}

export function clearThemeInspectorHover(): void {
  document.getElementById(THEME_HOVER_ID)?.remove();
}

function svgElement<Name extends keyof SVGElementTagNameMap>(
  name: Name,
): SVGElementTagNameMap[Name] {
  return document.createElementNS(SVG_NAMESPACE, name);
}

function spotlightRect(element: Element): {
  x: number;
  y: number;
  width: number;
  height: number;
  radius: number;
} | null {
  const bounds = element.getBoundingClientRect();
  if (
    bounds.width <= 0 ||
    bounds.height <= 0 ||
    bounds.right < 0 ||
    bounds.bottom < 0 ||
    bounds.left > window.innerWidth ||
    bounds.top > window.innerHeight
  ) {
    return null;
  }

  const padding = 5;
  const x = bounds.left - padding;
  const y = bounds.top - padding;
  const elementRadius =
    Number.parseFloat(window.getComputedStyle(element).borderTopLeftRadius) || 0;
  return {
    x,
    y,
    width: bounds.width + padding * 2,
    height: bounds.height + padding * 2,
    radius: Math.min(18, Math.max(7, elementRadius + padding)),
  };
}

export function showThemeInspectorHover(inspection: ThemeElementInspection, label: string): void {
  const rectangle = spotlightRect(inspection.element);
  if (!rectangle) {
    clearThemeInspectorHover();
    return;
  }

  let hover = document.getElementById(THEME_HOVER_ID);
  if (!hover) {
    hover = document.createElement("div");
    hover.id = THEME_HOVER_ID;
    hover.setAttribute("aria-hidden", "true");
    const tokenLabel = document.createElement("span");
    tokenLabel.dataset.themeInspectorHoverLabel = "";
    hover.append(tokenLabel);
    document.body.append(hover);
  }

  hover.style.left = `${rectangle.x}px`;
  hover.style.top = `${rectangle.y}px`;
  hover.style.width = `${rectangle.width}px`;
  hover.style.height = `${rectangle.height}px`;
  hover.style.borderRadius = `${rectangle.radius}px`;
  hover.dataset.placement = rectangle.y < 32 ? "below" : "above";
  const tokenLabel = hover.querySelector<HTMLElement>("[data-theme-inspector-hover-label]");
  if (tokenLabel) tokenLabel.textContent = label;
}

function renderThemeInspectorSpotlight(elements: ReadonlyArray<Element>): void {
  const rectangles = new Map<string, NonNullable<ReturnType<typeof spotlightRect>>>();
  for (const element of elements) {
    const rectangle = spotlightRect(element);
    if (!rectangle) continue;
    const key = [rectangle.x, rectangle.y, rectangle.width, rectangle.height]
      .map((value) => Math.round(value))
      .join(":");
    rectangles.set(key, rectangle);
  }

  if (rectangles.size === 0) {
    document.getElementById(THEME_SPOTLIGHT_ID)?.remove();
    return;
  }

  const existing = document.getElementById(THEME_SPOTLIGHT_ID);
  const reused = existing instanceof SVGSVGElement;
  const spotlight = existing instanceof SVGSVGElement ? existing : svgElement("svg");
  if (!reused) {
    existing?.remove();
    spotlight.id = THEME_SPOTLIGHT_ID;
    spotlight.setAttribute("aria-hidden", "true");
    spotlight.setAttribute("focusable", "false");
    document.body.append(spotlight);
  }
  spotlight.setAttribute("viewBox", `0 0 ${window.innerWidth} ${window.innerHeight}`);

  const definitions = svgElement("defs");
  const mask = svgElement("mask");
  mask.id = THEME_SPOTLIGHT_MASK_ID;
  mask.setAttribute("maskUnits", "userSpaceOnUse");
  const maskSurface = svgElement("rect");
  maskSurface.setAttribute("width", String(window.innerWidth));
  maskSurface.setAttribute("height", String(window.innerHeight));
  maskSurface.setAttribute("fill", "white");
  mask.append(maskSurface);

  const glowFilter = svgElement("filter");
  glowFilter.id = THEME_SPOTLIGHT_GLOW_ID;
  glowFilter.setAttribute("x", "-50%");
  glowFilter.setAttribute("y", "-50%");
  glowFilter.setAttribute("width", "200%");
  glowFilter.setAttribute("height", "200%");
  const blur = svgElement("feGaussianBlur");
  blur.setAttribute("stdDeviation", "5");
  blur.setAttribute("result", "blur");
  const merge = svgElement("feMerge");
  const blurredGlow = svgElement("feMergeNode");
  blurredGlow.setAttribute("in", "blur");
  const crispGlow = svgElement("feMergeNode");
  crispGlow.setAttribute("in", "SourceGraphic");
  merge.append(blurredGlow, crispGlow);
  glowFilter.append(blur, merge);
  definitions.append(mask, glowFilter);

  const glowGroup = svgElement("g");
  const rectangleElement = (rectangle: NonNullable<ReturnType<typeof spotlightRect>>) => {
    const element = svgElement("rect");
    element.setAttribute("x", String(rectangle.x));
    element.setAttribute("y", String(rectangle.y));
    element.setAttribute("width", String(rectangle.width));
    element.setAttribute("height", String(rectangle.height));
    element.setAttribute("rx", String(rectangle.radius));
    return element;
  };
  for (const rectangle of rectangles.values()) {
    const hole = rectangleElement(rectangle);
    hole.setAttribute("fill", "black");
    mask.append(hole);

    const glow = rectangleElement(rectangle);
    glow.setAttribute("class", "theme-inspector-spotlight-glow");
    glow.setAttribute("filter", `url(#${THEME_SPOTLIGHT_GLOW_ID})`);
    glowGroup.append(glow);
  }

  const dimmer = svgElement("rect");
  dimmer.setAttribute("class", "theme-inspector-spotlight-dimmer");
  dimmer.setAttribute("width", String(window.innerWidth));
  dimmer.setAttribute("height", String(window.innerHeight));
  dimmer.setAttribute("mask", `url(#${THEME_SPOTLIGHT_MASK_ID})`);
  spotlight.replaceChildren(definitions, dimmer, glowGroup);
}

export function refreshThemeInspectorSpotlight(): void {
  renderThemeInspectorSpotlight([
    ...document.querySelectorAll(`[${THEME_INSPECTOR_MATCH_ATTRIBUTE}]`),
  ]);
}

function elementHasVisibleText(element: Element): boolean {
  if (element.matches("input, textarea, select, option")) return true;
  return Array.from(element.childNodes).some(
    (node) => node.nodeType === Node.TEXT_NODE && Boolean(node.textContent?.trim()),
  );
}

function getThemePaintSnapshot(
  element: Element,
  { forHitTest = false }: { forHitTest?: boolean } = {},
): ThemePaintSnapshot | null {
  const style = window.getComputedStyle(element);
  if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
    return null;
  }

  const borderPaints: Array<string> = [];
  for (const [color, borderStyle, width] of [
    [style.borderTopColor, style.borderTopStyle, style.borderTopWidth],
    [style.borderRightColor, style.borderRightStyle, style.borderRightWidth],
    [style.borderBottomColor, style.borderBottomStyle, style.borderBottomWidth],
    [style.borderLeftColor, style.borderLeftStyle, style.borderLeftWidth],
  ] as const) {
    if (borderStyle !== "none" && Number.parseFloat(width) > 0) borderPaints.push(color);
  }
  if (style.outlineStyle !== "none" && Number.parseFloat(style.outlineWidth) > 0) {
    borderPaints.push(style.outlineColor);
  }
  if (style.borderImageSource !== "none") borderPaints.push(style.borderImageSource);
  if (style.boxShadow !== "none") borderPaints.push(style.boxShadow);

  const foregroundPaints: Array<string> = [];
  if (forHitTest || elementHasVisibleText(element)) foregroundPaints.push(style.color);
  if (element instanceof SVGElement) foregroundPaints.push(style.fill, style.stroke);
  if (element.matches("input, textarea")) foregroundPaints.push(style.caretColor);
  if (style.textDecorationLine !== "none") foregroundPaints.push(style.textDecorationColor);
  if (style.textShadow !== "none") foregroundPaints.push(style.textShadow);

  return {
    background: [style.backgroundColor, style.backgroundImage].join("\n"),
    border: borderPaints.join("\n"),
    foreground: foregroundPaints.join("\n"),
  };
}

function changedThemePaintKinds(
  before: ThemePaintSnapshot,
  after: ThemePaintSnapshot,
): ReadonlyArray<ThemePaintKind> {
  return THEME_PAINT_KIND_ORDER.filter((kind) => before[kind] !== after[kind]);
}

/**
 * Without a theme the app's tokens skip the theme variables, which a probe changes; apps/web's
 * editor always previews its draft, so they route through them. Route them through the standard
 * colors for the session, so a probe moves exactly what that color paints.
 */
function routeTokensThroughThemeVariables(root: HTMLElement): () => void {
  if (root.dataset.themeId !== undefined) return () => undefined;
  const colors = getStandardThemeColors(root.classList.contains("dark") ? "dark" : "light");
  root.dataset.themeId = THEME_TOKEN_PROBE_THEME_ID;
  for (const role of THEME_COLOR_ROLES) {
    root.style.setProperty(APP_THEME_VARIABLES[role], colors[role]);
  }
  return () => {
    for (const role of THEME_COLOR_ROLES) root.style.removeProperty(APP_THEME_VARIABLES[role]);
    delete root.dataset.themeId;
  };
}

function withThemeTokenProbeSession<Result>(run: () => Result): Result {
  const root = document.documentElement;
  const wasAlreadyProbing = root.hasAttribute(THEME_TOKEN_PROBE_ATTRIBUTE);
  if (!wasAlreadyProbing) root.setAttribute(THEME_TOKEN_PROBE_ATTRIBUTE, "");
  const unroute = wasAlreadyProbing ? () => undefined : routeTokensThroughThemeVariables(root);
  try {
    return run();
  } finally {
    unroute();
    // Flush restored tokens before re-enabling transitions; no paint may occur during probing.
    void window.getComputedStyle(root).color;
    if (!wasAlreadyProbing) root.removeAttribute(THEME_TOKEN_PROBE_ATTRIBUTE);
  }
}

function applyThemeTokenProbe(role: ThemeColorRole, probeColorOverride?: string): () => void {
  const root = document.documentElement;
  const variable = APP_THEME_VARIABLES[role];
  const originalValue = root.style.getPropertyValue(variable);
  const originalPriority = root.style.getPropertyPriority(variable);
  const resolvedValue = originalValue.trim().toLowerCase();
  const probeColor =
    probeColorOverride ??
    (resolvedValue === THEME_TOKEN_PROBE_COLOR
      ? THEME_TOKEN_ALTERNATE_PROBE_COLOR
      : THEME_TOKEN_PROBE_COLOR);
  root.style.setProperty(variable, probeColor, "important");

  return () => {
    if (originalValue) {
      root.style.setProperty(variable, originalValue, originalPriority);
    } else {
      root.style.removeProperty(variable);
    }
  };
}

function applyThemeTokenProbes(
  roles: ReadonlyArray<ThemeColorRole>,
  probeColorOverride?: string,
): () => void {
  const restores = roles.map((role) => applyThemeTokenProbe(role, probeColorOverride));
  return () => {
    for (const restore of restores.toReversed()) restore();
  };
}

function themeInspectorCandidates(): ReadonlyArray<Element> {
  return [document.body, ...document.body.querySelectorAll("*")].filter(
    (element) =>
      !element.closest("[data-theme-editor-panel]") &&
      !element.closest(`#${THEME_SPOTLIGHT_ID}, #${THEME_HOVER_ID}`),
  );
}

// One leading dark:, light:, focus-visible:, data-* or aria-* variant, optionally not-.
const THEME_VARIANT_PREFIX =
  /^(not-)?(dark|light|focus-visible|(?:data|aria)-(?:([\w-]+)|\[([\w-]+)(?:=([\w-]+))?\])):/;
// Ring and outline colors paint nothing without a non-zero width utility beside them.
const THEME_PAINT_WIDTH_UTILITY = /^(ring|outline)(?:-[1-9]\d*|-\[\d[^\]]*\])?$/;
// Palette, keyword and arbitrary colors; widths, sides and clips (ring-2, border-l, bg-clip-*) are not.
const THEME_NON_ROLE_COLOR =
  /^(?:transparent|current|inherit|black|white|[a-z]+-\d{2,3}|\[(?!(?:calc|clamp|min|max|url)\()[^\d\]][^\]]*\]|\(--.*\))(?:\/.*)?$/;

function isColorUtility(className: string, prefix: string): boolean {
  if (!className.startsWith(prefix)) return false;
  const value = className.slice(prefix.length);
  return (
    THEME_UTILITY_ROLES[value.split("/", 1)[0] ?? ""] !== undefined ||
    THEME_NON_ROLE_COLOR.test(value)
  );
}

function activeVariantUtilities(element: Element): ReadonlyArray<string> {
  const isDark = element.closest(".dark") !== null;
  const isActive = (variant: string, attribute: string, value: string | undefined) => {
    if (variant === "dark" || variant === "light") return (variant === "dark") === isDark;
    if (variant === "focus-visible") return element.matches(":focus-visible");
    const isAria = variant.startsWith("aria-");
    const attributeValue = element.getAttribute(`${isAria ? "aria" : "data"}-${attribute}`);
    // Tailwind's bare aria-foo: means [aria-foo="true"]; bare data-foo: only needs the attribute.
    if (isAria && !variant.includes("[")) return attributeValue === "true";
    return attributeValue !== null && (value === undefined || attributeValue === value);
  };
  return [...element.classList].flatMap((className) => {
    let utility = className;
    let active = true;
    for (let match; (match = THEME_VARIANT_PREFIX.exec(utility));) {
      const [prefix, negated, variant = "", bareAttribute, attribute, value] = match;
      utility = utility.slice(prefix.length);
      active &&=
        (negated !== undefined) !== isActive(variant, bareAttribute ?? attribute ?? "", value);
    }
    // Any variant left (hover:, in-data-*:, [&...]:) is one the inspector cannot evaluate.
    return active && utility !== className && !utility.includes(":") ? [utility] : [];
  });
}

function themeRoleFromUtilities(element: Element): ThemeColorRole | "unknown" | null {
  const base = [...element.classList].filter((className) => !className.includes(":"));
  const variants = activeVariantUtilities(element);
  const paintedWidths = new Set(
    [...variants, ...base].map((className) => THEME_PAINT_WIDTH_UTILITY.exec(className)?.[1]),
  );
  for (const kind of THEME_PAINT_KIND_ORDER) {
    for (const prefix of THEME_UTILITY_PREFIXES[kind]) {
      const utility = prefix.slice(0, -1);
      if ((utility === "ring" || utility === "outline") && !paintedWidths.has(utility)) continue;
      // Variant colors beat base ones; within a tier CSS order decides, so a disagreement must probe.
      const variantColors = variants.filter((className) => isColorUtility(className, prefix));
      const roles = new Set<ThemeColorRole | undefined>();
      for (const className of variantColors.length > 0 ? variantColors : base) {
        if (!isColorUtility(className, prefix)) continue;
        const value = className.slice(prefix.length);
        // CSS variables may resolve to a theme token, so probe computed styles instead.
        const end = value.startsWith("[") ? value.indexOf("]") : 0;
        if (value.startsWith("(") || value.slice(0, end).includes("var(--")) return "unknown";
        roles.add(THEME_UTILITY_ROLES[value.split("/", 1)[0] ?? ""]);
      }
      if (roles.size > 1) return "unknown";
      const [onlyRole] = roles;
      if (onlyRole) return onlyRole;
    }
  }
  return null;
}

function themeInspectionCandidates(initialElement: Element): ReadonlyArray<Element> {
  const candidates: Array<Element> = [];
  let element: Element | null = initialElement;
  while (element && element !== document.documentElement) {
    if (!element.closest("[data-theme-editor-panel]")) candidates.push(element);
    element = element.parentElement;
  }
  return candidates;
}

export function inspectThemeRoleFromUtilitiesAtElement(
  initialElement: Element,
): ThemeElementInspection | null {
  if (initialElement.closest("[data-theme-editor-panel]")) return null;
  for (const candidate of themeInspectionCandidates(initialElement)) {
    const role = themeRoleFromUtilities(candidate);
    if (role === "unknown") return null;
    if (role) return { element: candidate, role };
  }
  return null;
}

export function highlightThemeRoleUsage(roles: ReadonlyArray<ThemeColorRole>): number {
  clearThemeInspectorAttribute(THEME_INSPECTOR_MATCH_ATTRIBUTE);
  const candidates = themeInspectorCandidates();
  const matches = withThemeTokenProbeSession(() => {
    const baseline = new Map<Element, ThemePaintSnapshot>();
    for (const element of candidates) {
      const snapshot = getThemePaintSnapshot(element);
      if (snapshot) baseline.set(element, snapshot);
    }

    const restore = applyThemeTokenProbes(roles);
    const changed = new Set<Element>();
    try {
      for (const [element, before] of baseline) {
        const after = getThemePaintSnapshot(element);
        if (after && changedThemePaintKinds(before, after).length > 0) changed.add(element);
      }
    } finally {
      restore();
    }
    return changed;
  });

  const highlightedElements = new Set<Element>();
  for (const element of matches) {
    highlightedElements.add(
      element instanceof SVGElement ? (element.closest("svg") ?? element) : element,
    );
  }
  for (const element of highlightedElements) {
    element.setAttribute(THEME_INSPECTOR_MATCH_ATTRIBUTE, "");
  }
  renderThemeInspectorSpotlight([...highlightedElements]);
  return highlightedElements.size;
}

export function inspectThemeRoleAtElement(initialElement: Element): ThemeElementInspection | null {
  if (initialElement.closest("[data-theme-editor-panel]")) return null;

  const candidates = themeInspectionCandidates(initialElement);

  // Semantic Tailwind utilities reveal token dependencies without forced style recalculations per
  // pointerdown.
  const utilityInspection = inspectThemeRoleFromUtilitiesAtElement(initialElement);
  if (utilityInspection) return utilityInspection;

  return withThemeTokenProbeSession(() => {
    const baseline = new Map<Element, ThemePaintSnapshot>();
    for (const candidate of candidates) {
      const snapshot = getThemePaintSnapshot(candidate, { forHitTest: true });
      if (snapshot) baseline.set(candidate, snapshot);
    }
    if (baseline.size === 0) return null;

    const findMatch = (probeColorOverride?: string) => {
      const restoreAll = applyThemeTokenProbes(THEME_COLOR_ROLES, probeColorOverride);
      try {
        let index = 0;
        for (const [candidate, before] of baseline) {
          const after = getThemePaintSnapshot(candidate, { forHitTest: true });
          if (after) {
            const kind = changedThemePaintKinds(before, after)[0];
            if (kind) return { index, element: candidate, before, kind };
          }
          index++;
        }
        return null;
      } finally {
        restoreAll();
      }
    };

    const matchRank = (m: { index: number; kind: ThemePaintKind }) =>
      m.index * THEME_PAINT_KIND_ORDER.length + THEME_PAINT_KIND_ORDER.indexOf(m.kind);
    const primary = findMatch();
    // Skip the alternate pass only when no match can outrank (innermost element, highest paint kind).
    const alternate =
      primary && matchRank(primary) === 0 ? null : findMatch(THEME_TOKEN_ALTERNATE_PROBE_COLOR);
    const match =
      !primary || (alternate && matchRank(alternate) < matchRank(primary)) ? alternate : primary;
    if (!match) return null;

    const rangeChangesMatch = (
      roles: ReadonlyArray<ThemeColorRole>,
      probeColorOverride?: string,
    ): boolean => {
      const restoreRange = applyThemeTokenProbes(roles, probeColorOverride);
      try {
        const after = getThemePaintSnapshot(match.element, { forHitTest: true });
        return after !== null && after[match.kind] !== match.before[match.kind];
      } finally {
        restoreRange();
      }
    };

    // Going left on change preserves the lowest-index role in THEME_COLOR_ROLES.
    let low = 0;
    let high: number = THEME_COLOR_ROLES.length;
    while (high - low > 1) {
      const mid = Math.floor((low + high) / 2);
      const half = THEME_COLOR_ROLES.slice(low, mid);
      const changed =
        rangeChangesMatch(half) || rangeChangesMatch(half, THEME_TOKEN_ALTERNATE_PROBE_COLOR);
      if (changed) high = mid;
      else low = mid;
    }
    const role = THEME_COLOR_ROLES[low];
    return role ? { element: match.element, role } : null;
  });
}
