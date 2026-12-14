import type { ChatAsciiMatrixPattern } from "@t3tools/contracts/settings";

export type RgbTriple = readonly [number, number, number];
export type AsciiMatrixMode = "conversation" | "draft" | "preview";

export interface NebulaUniforms {
  readonly lobes: readonly [
    readonly [number, number, number, number],
    readonly [number, number, number, number],
    readonly [number, number, number, number],
  ];
  readonly hueBases: readonly [number, number, number, number];
}

export interface AsciiWaveField {
  readonly columns: number;
  readonly rows: number;
  readonly cellWidth: number;
  readonly cellHeight: number;
  readonly curr: Float32Array;
  readonly afterglow: Float32Array;
  disturbAtPixel: (x: number, y: number) => void;
  step: (dtSeconds: number) => boolean;
  isBusy: () => boolean;
  slopeAt: (col: number, row: number) => readonly [number, number];
}

const WAVE_STEP = 1 / 600;
const MAX_ADVANCE = 0.05;
const REST_HEIGHT = 0.003;
const SPEED_NEAR = 920;
const SPEED_FAR = 110;
const SPEED_FALLOFF = 210;
const GLOBAL_DAMPING = 2.05;
const BORDER_CELLS = 6;
const TURBULENCE = 0.45;
const TURBULENCE_SCALE = 180;
const SOURCE_FREQUENCY = 6;
const SOURCE_RADIUS = 34;
const SOURCE_DURATION = 0.22;
const SOURCE_AMPLITUDE = 1.4;
const SOURCE_DRIVE = 210;
const GLOW_DECAY = 1.85;
const WAVE_GAIN = 3.6;

const DARK_PRISM_STOPS: readonly RgbTriple[] = [
  [66, 133, 244],
  [155, 114, 203],
  [234, 67, 53],
  [251, 188, 4],
];

const LIGHT_PRISM_STOPS: readonly RgbTriple[] = [
  [37, 99, 235],
  [124, 58, 237],
  [234, 67, 53],
  [217, 119, 6],
];

const DARK_EMBER_STOPS: readonly RgbTriple[] = [
  [148, 74, 52],
  [217, 119, 87],
  [238, 155, 122],
  [246, 189, 96],
];

const LIGHT_EMBER_STOPS: readonly RgbTriple[] = [
  [154, 52, 18],
  [194, 89, 52],
  [217, 119, 87],
  [217, 119, 6],
];

const DARK_COBALT_STOPS: readonly RgbTriple[] = [
  [27, 73, 178],
  [49, 134, 255],
  [92, 198, 252],
  [140, 224, 255],
];

const LIGHT_COBALT_STOPS: readonly RgbTriple[] = [
  [29, 78, 216],
  [37, 99, 235],
  [2, 132, 199],
  [56, 189, 248],
];

const DARK_HORIZON_PRISM: readonly RgbTriple[] = [
  [63, 125, 224],
  [135, 100, 200],
  [206, 88, 108],
  [126, 104, 212],
  [74, 164, 216],
  [45, 154, 130],
];

const DARK_HORIZON_EMBER: readonly RgbTriple[] = [
  [219, 105, 64],
  [242, 158, 64],
  [245, 194, 99],
  [181, 84, 61],
];

const DARK_HORIZON_COBALT: readonly RgbTriple[] = [
  [49, 134, 255],
  [25, 52, 115],
  [92, 198, 252],
  [187, 226, 255],
];

const LIGHT_HORIZON_PRISM: readonly RgbTriple[] = [
  [37, 99, 235],
  [124, 58, 237],
  [234, 67, 53],
  [217, 119, 6],
  [2, 132, 199],
];

export const MATRIX_SPECTRUM_STOPS: Record<
  ChatAsciiMatrixPattern,
  { readonly dark: readonly RgbTriple[]; readonly light: readonly RgbTriple[] }
> = {
  ripple: { dark: DARK_PRISM_STOPS, light: LIGHT_PRISM_STOPS },
  aurora: { dark: DARK_EMBER_STOPS, light: LIGHT_EMBER_STOPS },
  topo: { dark: DARK_COBALT_STOPS, light: LIGHT_COBALT_STOPS },
  custom: { dark: DARK_PRISM_STOPS, light: LIGHT_PRISM_STOPS },
};

export const HORIZON_SPECTRUM_STOPS: Record<
  ChatAsciiMatrixPattern,
  { readonly dark: readonly RgbTriple[]; readonly light: readonly RgbTriple[] }
> = {
  ripple: { dark: DARK_HORIZON_PRISM, light: LIGHT_HORIZON_PRISM },
  aurora: { dark: DARK_HORIZON_EMBER, light: LIGHT_EMBER_STOPS },
  topo: { dark: DARK_HORIZON_COBALT, light: LIGHT_COBALT_STOPS },
  custom: { dark: DARK_HORIZON_PRISM, light: LIGHT_HORIZON_PRISM },
};

export function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

export function smooth01(t: number): number {
  const x = clamp01(t);
  return x * x * (3 - 2 * x);
}

export function hash2(ix: number, iy: number): number {
  let h = (Math.imul(ix | 0, 374761393) + Math.imul(iy | 0, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h = h ^ (h >>> 16);
  return (h >>> 0) / 4294967296;
}

export function valueNoise(x: number, y: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const u = fx * fx * (3 - 2 * fx);
  const v = fy * fy * (3 - 2 * fy);
  const n00 = hash2(ix, iy);
  const n10 = hash2(ix + 1, iy);
  const n01 = hash2(ix, iy + 1);
  const n11 = hash2(ix + 1, iy + 1);
  const nx0 = n00 + (n10 - n00) * u;
  const nx1 = n01 + (n11 - n01) * u;
  return nx0 + (nx1 - nx0) * v;
}

function fractalNoise(x: number, y: number, octaves = 3): number {
  let sum = 0;
  let amp = 1;
  let freq = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i += 1) {
    sum += valueNoise(x * freq, y * freq) * amp;
    norm += amp;
    amp *= 0.5;
    freq *= 2;
  }
  return norm > 0 ? sum / norm : 0;
}

export function cloudClear(
  wx: number,
  wy: number,
  pattern: ChatAsciiMatrixPattern = "ripple",
): number {
  const base = fractalNoise(wx / 100, wy / 100, 3);
  const field =
    pattern === "topo"
      ? base * 0.84 + (0.5 + 0.5 * Math.sin(wx * 0.015 - wy * 0.012 + base * 4.2)) * 0.16
      : base;
  return 0.22 + 0.78 * smooth01((field - 0.595) / 0.2);
}

export function patchClear(wx: number, wy: number): number {
  const n = valueNoise(wx / 60 + 13.7, wy / 60 + 29.1);
  return 0.3 + 0.7 * smooth01((n - 0.35) / 0.3);
}

export function sampleCyclicSpectrumRgb(
  stops: readonly RgbTriple[],
  u: number,
  out: [number, number, number] = [0, 0, 0],
): [number, number, number] {
  const len = stops.length;
  const wrapped = ((u % 1) + 1) % 1;
  const scaled = wrapped * len;
  const i0 = Math.floor(scaled) % len;
  const i1 = (i0 + 1) % len;
  const frac = scaled - Math.floor(scaled);
  const a = stops[i0] ?? stops[0]!;
  const b = stops[i1] ?? stops[0]!;
  out[0] = Math.round(a[0] + (b[0] - a[0]) * frac);
  out[1] = Math.round(a[1] + (b[1] - a[1]) * frac);
  out[2] = Math.round(a[2] + (b[2] - a[2]) * frac);
  return out;
}

export function sampleLinearSpectrumRgb(
  stops: readonly RgbTriple[],
  u: number,
  out: [number, number, number] = [0, 0, 0],
): [number, number, number] {
  const maxIndex = Math.max(0, stops.length - 1);
  const scaled = clamp01(u) * maxIndex;
  const i0 = Math.min(maxIndex, Math.floor(scaled));
  const i1 = Math.min(maxIndex, i0 + 1);
  const frac = scaled - i0;
  const a = stops[i0] ?? stops[0]!;
  const b = stops[i1] ?? stops[0]!;
  out[0] = a[0] + (b[0] - a[0]) * frac;
  out[1] = a[1] + (b[1] - a[1]) * frac;
  out[2] = a[2] + (b[2] - a[2]) * frac;
  return out;
}

export function computeNebulaLobes(
  width: number,
  height: number,
  pattern: ChatAsciiMatrixPattern,
  mode: AsciiMatrixMode,
): NebulaUniforms {
  const diag = Math.max(120, Math.hypot(width, height));
  const isPreview = mode === "preview";

  if (pattern === "aurora") {
    return {
      lobes: [
        [width * 0.22, height * (isPreview ? 0.72 : 0.78), diag * (isPreview ? 0.56 : 0.46), 1.0],
        [width * 0.78, height * (isPreview ? 0.62 : 0.68), diag * (isPreview ? 0.52 : 0.44), 0.94],
        [width * 0.48, height * (isPreview ? 0.26 : 0.34), diag * (isPreview ? 0.44 : 0.36), 0.74],
      ],
      hueBases: [0.22, 0.52, 0.84, isPreview ? 0.78 : 0.68],
    };
  }

  if (pattern === "topo") {
    return {
      lobes: [
        [width * 0.16, height * 0.22, diag * (isPreview ? 0.54 : 0.44), 0.96],
        [width * 0.84, height * 0.46, diag * (isPreview ? 0.56 : 0.48), 1.0],
        [width * 0.36, height * 0.84, diag * (isPreview ? 0.5 : 0.42), 0.88],
      ],
      hueBases: [0.08, 0.42, 0.74, isPreview ? 0.8 : 0.7],
    };
  }

  // Asymmetric 3-lobe prism constellation shared by Prism matrix ("ripple") and Custom.
  return {
    lobes: [
      [width * 0.17, height * (isPreview ? 0.24 : 0.26), diag * (isPreview ? 0.55 : 0.45), 1.0],
      [width * 0.85, height * (isPreview ? 0.44 : 0.48), diag * (isPreview ? 0.56 : 0.47), 0.96],
      [width * 0.34, height * (isPreview ? 0.84 : 0.82), diag * (isPreview ? 0.52 : 0.42), 0.88],
    ],
    hueBases:
      pattern === "custom"
        ? [0.06, 0.39, 0.72, isPreview ? 0.8 : 0.72]
        : [0.02, 0.36, 0.68, isPreview ? 0.8 : 0.7],
  };
}

interface WaveSource {
  x: number;
  y: number;
  age: number;
}

export function createAsciiWaveField(
  columns: number,
  rows: number,
  cellWidth: number,
  cellHeight: number,
): AsciiWaveField {
  const safeCols = Math.max(4, columns);
  const safeRows = Math.max(4, rows);
  const count = safeCols * safeRows;

  let curr = new Float32Array(count);
  let next = new Float32Array(count);
  const vel = new Float32Array(count);
  const afterglow = new Float32Array(count);
  const speedNoise = new Float32Array(count);

  const invDx2 = 1 / Math.max(16, cellWidth * cellWidth);
  const invDy2 = 1 / Math.max(16, cellHeight * cellHeight);
  const inv2Dx = 0.5 / Math.max(4, cellWidth);
  const inv2Dy = 0.5 / Math.max(4, cellHeight);

  for (let r = 0; r < safeRows; r += 1) {
    const wy = (r + 0.5) * cellHeight;
    for (let c = 0; c < safeCols; c += 1) {
      const wx = (c + 0.5) * cellWidth;
      const n = valueNoise(wx / TURBULENCE_SCALE, wy / TURBULENCE_SCALE);
      speedNoise[r * safeCols + c] = 1 + (n - 0.5) * 2 * TURBULENCE;
    }
  }

  let busy = false;
  let lastSourceX = safeCols * cellWidth * 0.5;
  let lastSourceY = safeRows * cellHeight * 0.5;
  const sources: WaveSource[] = [];

  const disturbAtPixel = (x: number, y: number) => {
    lastSourceX = x;
    lastSourceY = y;
    sources.push({ x, y, age: 0 });
    if (sources.length > 4) {
      sources.shift();
    }
    busy = true;
  };

  const applyActiveSources = (dt: number) => {
    for (let s = sources.length - 1; s >= 0; s -= 1) {
      const src = sources[s]!;
      src.age += dt;
      if (src.age >= SOURCE_DURATION) {
        sources.splice(s, 1);
        continue;
      }
      const env = Math.sin((Math.PI * src.age) / SOURCE_DURATION);
      const osc = Math.sin(2 * Math.PI * SOURCE_FREQUENCY * src.age);
      const strength = SOURCE_AMPLITUDE * env * osc * dt * SOURCE_DRIVE;
      const rSpan = SOURCE_RADIUS * 2.5;
      const minC = Math.max(1, Math.floor((src.x - rSpan) / cellWidth));
      const maxC = Math.min(safeCols - 2, Math.ceil((src.x + rSpan) / cellWidth));
      const minR = Math.max(1, Math.floor((src.y - rSpan) / cellHeight));
      const maxR = Math.min(safeRows - 2, Math.ceil((src.y + rSpan) / cellHeight));
      const invTwoSigma2 = 1 / (2 * SOURCE_RADIUS * SOURCE_RADIUS);

      for (let r = minR; r <= maxR; r += 1) {
        const dy = (r + 0.5) * cellHeight - src.y;
        const dy2 = dy * dy;
        for (let c = minC; c <= maxC; c += 1) {
          const dx = (c + 0.5) * cellWidth - src.x;
          const g = Math.exp(-(dx * dx + dy2) * invTwoSigma2);
          vel[r * safeCols + c]! += strength * g;
        }
      }
    }
  };

  const step = (dtSeconds: number): boolean => {
    if (!busy && sources.length === 0) return false;

    const clampedAdvance = Math.min(MAX_ADVANCE, Math.max(0, dtSeconds));
    if (clampedAdvance <= 0) return busy;

    const subSteps = Math.max(1, Math.ceil(clampedAdvance / WAVE_STEP));
    const dt = clampedAdvance / subSteps;

    // Keep CFL margin strictly below instability even on compact 6x12 preview grids.
    const maxSafeSpeed = 0.55 / (dt * Math.hypot(1 / cellWidth, 1 / cellHeight));
    const maxC2 = maxSafeSpeed * maxSafeSpeed;

    for (let s = 0; s < subSteps; s += 1) {
      applyActiveSources(dt);

      for (let r = 1; r < safeRows - 1; r += 1) {
        const py = (r + 0.5) * cellHeight;
        const dySrc = py - lastSourceY;
        const edgeY = Math.min(r, safeRows - 1 - r);
        const rowOffset = r * safeCols;

        for (let c = 1; c < safeCols - 1; c += 1) {
          const idx = rowOffset + c;
          const h = curr[idx]!;
          const lap =
            (curr[idx - 1]! + curr[idx + 1]! - 2 * h) * invDx2 +
            (curr[idx - safeCols]! + curr[idx + safeCols]! - 2 * h) * invDy2;

          const px = (c + 0.5) * cellWidth;
          const dxSrc = px - lastSourceX;
          const dist = Math.hypot(dxSrc, dySrc);
          const baseSpeed = SPEED_FAR + (SPEED_NEAR - SPEED_FAR) * Math.exp(-dist / SPEED_FALLOFF);
          const speed = baseSpeed * speedNoise[idx]!;
          const c2 = Math.min(maxC2, speed * speed);

          const edgeDist = Math.min(c, safeCols - 1 - c, edgeY);
          const borderRatio =
            edgeDist < BORDER_CELLS ? (BORDER_CELLS - edgeDist) / BORDER_CELLS : 0;
          const damp = GLOBAL_DAMPING + borderRatio * borderRatio * 18;

          const nextVel = (vel[idx]! + c2 * lap * dt) / (1 + damp * dt);
          vel[idx] = nextVel;
          next[idx] = h + nextVel * dt;
        }
      }

      const prev = curr;
      curr = next;
      next = prev;
    }

    const glowFactor = Math.exp(-GLOW_DECAY * clampedAdvance);
    let maxHeight = 0;
    let maxGlow = 0;

    for (let i = 0; i < count; i += 1) {
      const absH = Math.abs(curr[i]!);
      if (absH > maxHeight) maxHeight = absH;
      const glowSample = clamp01(absH * WAVE_GAIN * 0.72);
      const updatedGlow = Math.max(afterglow[i]! * glowFactor, glowSample);
      afterglow[i] = updatedGlow;
      if (updatedGlow > maxGlow) maxGlow = updatedGlow;
    }

    if (sources.length === 0 && maxHeight <= REST_HEIGHT && maxGlow <= 0.008) {
      curr.fill(0);
      next.fill(0);
      vel.fill(0);
      afterglow.fill(0);
      busy = false;
      return false;
    }

    return true;
  };

  const slopeAt = (col: number, row: number): readonly [number, number] => {
    const c0 = Math.max(0, col - 1);
    const c1 = Math.min(safeCols - 1, col + 1);
    const r0 = Math.max(0, row - 1);
    const r1 = Math.min(safeRows - 1, row + 1);
    const dhdx = (curr[row * safeCols + c1]! - curr[row * safeCols + c0]!) * inv2Dx;
    const dhdy = (curr[r1 * safeCols + col]! - curr[r0 * safeCols + col]!) * inv2Dy;
    return [dhdx, dhdy];
  };

  return {
    columns: safeCols,
    rows: safeRows,
    cellWidth,
    cellHeight,
    get curr() {
      return curr;
    },
    afterglow,
    disturbAtPixel,
    step,
    isBusy: () => busy,
    slopeAt,
  };
}
