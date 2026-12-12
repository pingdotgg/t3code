// The only copy of the mark's geometry: components import it and the icon exporters generate every SVG and PNG from it.

export const BRAND_MARK_GRID = 32;

// Further cuts (micro, macro, one-piece) are added here as data, drawn on the same grid.
export const BRAND_MARK_CUTS = {
  standard: "M18 2L16 20H2ZM22 8L30 20H20ZM2 24H30L24 30H8Z",
} as const;

export type BrandMarkCut = keyof typeof BRAND_MARK_CUTS;

export interface BrandMarkPoint {
  readonly x: number;
  readonly y: number;
}

export interface BrandMarkGeometry {
  readonly bounds: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly centroid: BrandMarkPoint;
  readonly area: number;
}

const PATH_TOKEN = /[MmLlHhVvZz]|-?(?:\d+\.?\d*|\.\d+)/g;

/** Absolute pieces of a path drawn only with straight segments. */
export function parseBrandMarkPolygons(path: string): ReadonlyArray<ReadonlyArray<BrandMarkPoint>> {
  const tokens = path.match(PATH_TOKEN) ?? [];
  if (tokens.join("").length !== path.replace(/[\s,]/g, "").length) {
    throw new Error("A brand mark path may only use the M, L, H, V and Z commands.");
  }
  const polygons: BrandMarkPoint[][] = [];
  let current: BrandMarkPoint[] = [];
  let cursor: BrandMarkPoint = { x: 0, y: 0 };
  let start = cursor;
  let command = "";
  let index = 0;
  const number = () => {
    const token = tokens[index++];
    const value = Number(token);
    if (token === undefined || !Number.isFinite(value)) {
      throw new Error(`The brand mark path is missing a coordinate for "${command}".`);
    }
    return value;
  };
  const closePolygon = () => {
    if (current.length >= 3) polygons.push(current);
    current = [];
  };

  while (index < tokens.length) {
    const token = tokens[index]!;
    if (/[A-Za-z]/.test(token)) {
      command = token;
      index++;
    } else if (command === "M" || command === "m") {
      command = command === "M" ? "L" : "l";
    } else if (command === "Z" || command === "z") {
      throw new Error("A brand mark path has a coordinate after closepath.");
    }
    const relative = command === command.toLowerCase();
    // A drawing command right after closepath starts a new piece at the closed piece's start.
    if (current.length === 0 && "LHV".includes(command.toUpperCase())) current.push(cursor);
    switch (command.toUpperCase()) {
      case "M": {
        closePolygon();
        const x = number();
        const y = number();
        cursor = relative ? { x: cursor.x + x, y: cursor.y + y } : { x, y };
        start = cursor;
        current.push(cursor);
        break;
      }
      case "L": {
        const x = number();
        const y = number();
        cursor = relative ? { x: cursor.x + x, y: cursor.y + y } : { x, y };
        current.push(cursor);
        break;
      }
      case "H": {
        const x = number();
        cursor = { x: relative ? cursor.x + x : x, y: cursor.y };
        current.push(cursor);
        break;
      }
      case "V": {
        const y = number();
        cursor = { x: cursor.x, y: relative ? cursor.y + y : y };
        current.push(cursor);
        break;
      }
      case "Z": {
        closePolygon();
        cursor = start;
        break;
      }
      default:
        throw new Error("A brand mark path must start with a moveto.");
    }
  }
  closePolygon();
  return polygons;
}

// Pieces are disjoint, so each one counts by its absolute area; holes are not supported.
export function measureBrandMark(path: string): BrandMarkGeometry {
  const polygons = parseBrandMarkPolygons(path);
  if (polygons.length === 0) throw new Error("A brand mark path must draw at least one piece.");
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let area = 0;
  let momentX = 0;
  let momentY = 0;
  for (const polygon of polygons) {
    let signedArea = 0;
    let cx = 0;
    let cy = 0;
    polygon.forEach((point, i) => {
      const next = polygon[(i + 1) % polygon.length]!;
      const cross = point.x * next.y - next.x * point.y;
      signedArea += cross;
      cx += (point.x + next.x) * cross;
      cy += (point.y + next.y) * cross;
      minX = Math.min(minX, point.x);
      minY = Math.min(minY, point.y);
      maxX = Math.max(maxX, point.x);
      maxY = Math.max(maxY, point.y);
    });
    signedArea /= 2;
    if (signedArea === 0) continue;
    const pieceArea = Math.abs(signedArea);
    area += pieceArea;
    momentX += (cx / (6 * signedArea)) * pieceArea;
    momentY += (cy / (6 * signedArea)) * pieceArea;
  }
  if (area === 0) throw new Error("A brand mark path must enclose some area.");
  return {
    bounds: { x: minX, y: minY, width: maxX - minX, height: maxY - minY },
    centroid: { x: momentX / area, y: momentY / area },
    area,
  };
}
