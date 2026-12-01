// Loaded only when a mermaid block renders: Pele and each diagram type are their own chunks.
import DOMPurify from "dompurify";
import type { DiagramType } from "pele/lazy";

type Pele = typeof import("pele/lazy");

let coreLoad: Promise<Pele> | null = null;
const diagramLoads = new Map<DiagramType, Promise<boolean>>();

function loadCore(): Promise<Pele> {
  // A failed load is retried the next time a diagram draws.
  coreLoad ??= import("pele/lazy").catch((error: unknown) => {
    coreLoad = null;
    return Promise.reject(error);
  });
  return coreLoad;
}

function loadDiagramType(pele: Pele, type: DiagramType): Promise<boolean> {
  let load = diagramLoads.get(type);
  if (load === undefined) {
    load = pele.load(type).catch(() => false);
    diagramLoads.set(type, load);
  }
  return load;
}

let purifier: ReturnType<typeof DOMPurify> | null = null;

// apps/web sanitizeDiagramSvg: diagrams can come from untrusted PR descriptions. Pele escapes
// labels and links and images are off; this is defense in depth against navigation, script or
// remote fetches.
function sanitizeDiagramSvg(svg: string): Node {
  purifier ??= DOMPurify(window);
  return purifier.sanitize(svg, {
    FORBID_ATTR: ["href", "xlink:href", "src", "srcset"],
    FORBID_TAGS: ["a", "image", "foreignObject", "style"],
    USE_PROFILES: { svg: true, svgFilters: true },
    RETURN_DOM_FRAGMENT: true,
  });
}

// apps/web's `.pele` rule: Pele colors through these, so a theme change recolors the diagram
// without drawing it again.
const PELE_COLORS: ReadonlyArray<readonly [string, string]> = [
  ["--pele-bg", "var(--background)"],
  ["--pele-fg", "var(--foreground)"],
  ["--pele-muted", "var(--muted-foreground)"],
  ["--pele-line", "var(--muted-foreground)"],
  ["--pele-surface", "var(--secondary)"],
  ["--pele-surface-alt", "var(--accent)"],
  ["--pele-border", "color-mix(in srgb, var(--foreground) 28%, transparent)"],
  ["--pele-accent", "var(--primary)"],
  ["--pele-critical", "var(--destructive)"],
];

export type MermaidResult =
  | { readonly _tag: "Drawn"; readonly destroy: () => void }
  | { readonly _tag: "Unloaded" }
  | { readonly _tag: "Failed"; readonly message: string | null };

/** Draws `source` into `container` as apps/web MermaidDiagram does. */
export async function mountMermaid(container: HTMLElement, source: string): Promise<MermaidResult> {
  const pele = await loadCore().catch(() => null);
  if (pele === null) return { _tag: "Unloaded" };
  const type = (() => {
    try {
      return pele.detectType(source);
    } catch {
      return null;
    }
  })();
  if (type === null) return { _tag: "Failed", message: null };
  if (!(await loadDiagramType(pele, type))) return { _tag: "Unloaded" };
  for (const [name, value] of PELE_COLORS) container.style.setProperty(name, value);
  let failure: unknown = null;
  const mounted = pele.mount(container, source, {
    links: false,
    images: false,
    zoom: false,
    // Keep the author's direction; a wide diagram scales down to fit instead of turning.
    autoDirection: false,
    sanitize: sanitizeDiagramSvg,
    onError: (error) => {
      failure = error;
    },
  });
  const error = failure ?? mounted.error;
  if (error) {
    mounted.destroy();
    return { _tag: "Failed", message: error instanceof Error ? error.message : null };
  }
  return { _tag: "Drawn", destroy: () => mounted.destroy() };
}
