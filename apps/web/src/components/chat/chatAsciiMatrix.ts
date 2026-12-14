import type { ChatAsciiMatrixPattern } from "@t3tools/contracts/settings";
import {
  type AsciiMatrixMode,
  type AsciiWaveField,
  type NebulaUniforms,
  type RgbTriple,
  HORIZON_SPECTRUM_STOPS,
  MATRIX_SPECTRUM_STOPS,
  clamp01,
  cloudClear,
  computeNebulaLobes,
  createAsciiWaveField,
  hash2,
  patchClear,
  sampleCyclicSpectrumRgb,
  sampleLinearSpectrumRgb,
  smooth01,
  valueNoise,
} from "./chatAsciiWave";

export type { AsciiMatrixMode };

export interface AsciiThemeInk {
  readonly fg: RgbTriple;
  readonly isDark: boolean;
}

export interface AsciiMatrixSession {
  resize: (width: number, height: number) => void;
  draw: () => void;
  step: (dtSeconds: number) => boolean;
  disturbAtPixel: (x: number, y: number) => void;
  disturbRelative: (nx: number, ny: number) => void;
  isBusy: () => boolean;
  updateConfig: (next: {
    pattern: ChatAsciiMatrixPattern;
    text: string;
    opacity: number;
    mode: AsciiMatrixMode;
  }) => void;
  refreshTheme: () => void;
  dispose: () => void;
}

const DIGITS = "0123456789";
const LETTERS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
const STANDARD_GLYPHS = Array.from(DIGITS + LETTERS);
const ATLAS_COLS = 16;
const MAX_ATLAS_GLYPHS = 255;

const LIGHT_COOL_SLATE: RgbTriple = [74, 90, 118];
const DARK_TITANIUM: RgbTriple = [232, 236, 245];
const WIDE_CHAR_RE =
  /[\u1100-\u11FF\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFE10-\uFE6F\uFF01-\uFF60\u{1F300}-\u{1FAFF}]/u;

let swatchCtx: CanvasRenderingContext2D | null = null;

function getSwatchContext(): CanvasRenderingContext2D | null {
  if (swatchCtx) return swatchCtx;
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  swatchCtx = canvas.getContext("2d", { willReadFrequently: true });
  return swatchCtx;
}

function expandCssVars(computed: CSSStyleDeclaration, raw: string, depth = 0): string {
  if (depth > 8 || !raw.includes("var(")) return raw;
  return raw.replace(
    /var\(\s*(--[A-Za-z0-9_-]+)\s*(?:,\s*([^)]+))?\)/g,
    (_match, name: string, fallback?: string) => {
      const value = computed.getPropertyValue(name).trim();
      if (value) return expandCssVars(computed, value, depth + 1);
      return fallback ? expandCssVars(computed, fallback.trim(), depth + 1) : "";
    },
  );
}

function resolveCssColorRgb(
  computed: CSSStyleDeclaration,
  varName: string,
  fallback: RgbTriple,
): RgbTriple {
  const raw = computed.getPropertyValue(varName).trim();
  const expanded = raw ? expandCssVars(computed, raw) : "";
  if (!expanded) return fallback;

  const ctx = getSwatchContext();
  if (!ctx) return fallback;

  ctx.clearRect(0, 0, 1, 1);
  // Sentinel detects Color 4 expressions the current runtime ignores without throwing.
  ctx.fillStyle = "rgb(1, 2, 3)";
  ctx.fillStyle = expanded;
  if (ctx.fillStyle === "#010203" && !/^#010203$/i.test(expanded)) {
    return fallback;
  }
  ctx.fillRect(0, 0, 1, 1);
  const data = ctx.getImageData(0, 0, 1, 1).data;
  if ((data[3] ?? 0) === 0) return fallback;
  return [data[0] ?? fallback[0], data[1] ?? fallback[1], data[2] ?? fallback[2]];
}

function mixRgb(a: RgbTriple, b: RgbTriple, t: number): RgbTriple {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

export function resolveAsciiThemeInk(el: Element): AsciiThemeInk {
  const doc = el.ownerDocument;
  const win = doc.defaultView;
  if (!win) {
    return { fg: DARK_TITANIUM, isDark: true };
  }

  const computed = win.getComputedStyle(el);
  const bg = resolveCssColorRgb(computed, "--background", [12, 14, 18]);
  const bgLum = (0.2126 * bg[0] + 0.7152 * bg[1] + 0.0722 * bg[2]) / 255;
  const hasDarkClass = doc.documentElement.classList.contains("dark");
  const isDark = hasDarkClass || bgLum < 0.5;

  const rawFg = resolveCssColorRgb(computed, "--foreground", isDark ? DARK_TITANIUM : [36, 41, 47]);
  const fg = isDark ? mixRgb(rawFg, DARK_TITANIUM, 0.25) : mixRgb(rawFg, LIGHT_COOL_SLATE, 0.5);
  return { fg, isDark };
}

function intensityFromOpacity(opacity: number): number {
  const normalized = clamp01((opacity - 5) / 40);
  return 0.35 + normalized * 1.15;
}

export function renderHorizonAuraCanvas(opts: {
  readonly canvas: HTMLCanvasElement;
  readonly width: number;
  readonly height: number;
  readonly pattern: ChatAsciiMatrixPattern;
  readonly opacity: number;
  readonly mode: AsciiMatrixMode;
  readonly isDark: boolean;
}): void {
  const { canvas, width, height, pattern, opacity, mode, isDark } = opts;
  const ctx = canvas.getContext("2d");
  if (!ctx || width <= 0 || height <= 0) return;

  const pw = Math.max(1, Math.round(width));
  const ph = Math.max(1, Math.round(height));
  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw;
    canvas.height = ph;
  }

  ctx.clearRect(0, 0, pw, ph);

  const reach =
    pattern === "aurora"
      ? mode === "preview"
        ? 0.72
        : mode === "draft"
          ? 0.5
          : 0.42
      : pattern === "topo"
        ? mode === "preview"
          ? 0.62
          : mode === "draft"
            ? 0.42
            : 0.34
        : mode === "preview"
          ? 0.58
          : mode === "draft"
            ? 0.38
            : 0.32;

  const startY = Math.max(0, Math.floor(ph * (1 - Math.min(0.95, reach * 1.45))));
  const bandHeight = ph - startY;
  if (bandHeight <= 0) return;

  const stops = isDark
    ? HORIZON_SPECTRUM_STOPS[pattern].dark
    : HORIZON_SPECTRUM_STOPS[pattern].light;
  const intensity = intensityFromOpacity(opacity);
  const mistPeak =
    (pattern === "aurora" ? (isDark ? 0.24 : 0.2) : isDark ? 0.17 : 0.15) * intensity;
  const dotPeak = (pattern === "aurora" ? 0.25 : 0.22) * intensity;
  const phase = pattern === "aurora" ? 0.9 : pattern === "topo" ? 2.1 : 0.35;
  const edgeWidth = mode === "preview" ? 0.06 : 0.13;
  const gridSpacing = mode === "preview" ? 9 : 13;

  const image = ctx.createImageData(pw, bandHeight);
  const pixels = image.data;
  const rgb: [number, number, number] = [0, 0, 0];

  for (let row = 0; row < bandHeight; row += 1) {
    const py = startY + row;
    const uY = 1 - (py + 0.5) / ph;
    const yN = uY / reach;
    const perspective = 1 / (0.55 + uY * 2.2);
    const gB = 180 * Math.log(0.55 + uY * 2.2);
    const rowBase = row * pw * 4;

    for (let px = 0; px < pw; px += 1) {
      const uX = (px + 0.5) / pw;
      const wA = Math.sin(uX * 5.2 - phase * 0.68);
      const wB = Math.sin(uX * 8.6 + phase * 0.46 + 1.4);
      const crest = 0.82 + 0.24 * (0.5 + 0.32 * wA + 0.18 * wB);
      const yEff = yN / crest;
      if (yEff > 1.42) continue;

      const gV = Math.exp(-yEff * yEff * 2.35) * (1 - smooth01((yEff - 0.82) / 0.56));
      if (gV <= 0.002) continue;

      const eFd = smooth01(uX / edgeWidth) * smooth01((1 - uX) / edgeWidth);
      const laneAtten =
        mode === "conversation" ? 0.62 + 0.38 * smooth01(Math.abs(uX - 0.5) / 0.38) : 1;

      const jt =
        (valueNoise(uX * 6.5 + 3.1, yN * 3.8 + 1.7) - 0.5) * 0.68 + (wA * 0.65 + wB * 0.35) * 0.24;
      sampleLinearSpectrumRgb(stops, uX + jt * 0.34, rgb);

      const gx = (px - pw * 0.5) * perspective;
      const gy = gB + 10 * Math.sin(gx * 0.007 + phase * 0.42);
      const fx = gx / gridSpacing - Math.round(gx / gridSpacing);
      const fy = gy / gridSpacing - Math.round(gy / gridSpacing);
      const dt = Math.hypot(fx, fy);
      const dotMask = (1 - smooth01((dt - 0.13) / 0.13)) * (1 - smooth01((yEff - 0.12) / 0.68));

      const alpha = clamp01((gV * mistPeak + dotMask * gV * dotPeak) * eFd * laneAtten);
      if (alpha <= 0.002) continue;

      const offset = rowBase + px * 4;
      pixels[offset] = Math.round(rgb[0]);
      pixels[offset + 1] = Math.round(rgb[1]);
      pixels[offset + 2] = Math.round(rgb[2]);
      pixels[offset + 3] = Math.round(alpha * 255);
    }
  }

  ctx.putImageData(image, 0, startY);
}

interface GlyphSpec {
  readonly glyphs: readonly string[];
  readonly customSequence: readonly number[] | null;
  readonly cellWidth: number;
  readonly cellHeight: number;
  readonly fontSize: number;
}

function buildGlyphSpec(
  pattern: ChatAsciiMatrixPattern,
  text: string,
  mode: AsciiMatrixMode,
): GlyphSpec {
  const isPreview = mode === "preview";
  const baseCellW = isPreview ? 6 : 7;
  const baseCellH = isPreview ? 12 : 15;
  const baseFont = isPreview ? 8.5 : 10;

  if (pattern !== "custom") {
    return {
      glyphs: STANDARD_GLYPHS,
      customSequence: null,
      cellWidth: baseCellW,
      cellHeight: baseCellH,
      fontSize: baseFont,
    };
  }

  const rawChars = Array.from(text.trim());
  if (rawChars.length === 0) {
    return {
      glyphs: STANDARD_GLYPHS,
      customSequence: null,
      cellWidth: baseCellW,
      cellHeight: baseCellH,
      fontSize: baseFont,
    };
  }

  const uniqueGlyphs: string[] = [];
  const glyphMap = new Map<string, number>();
  const sequence: number[] = [];
  let hasWide = false;

  for (const ch of rawChars) {
    if (WIDE_CHAR_RE.test(ch)) hasWide = true;
    const normalized = /\s/.test(ch) ? " " : ch;
    let idx = glyphMap.get(normalized);
    if (idx === undefined) {
      if (uniqueGlyphs.length >= MAX_ATLAS_GLYPHS) {
        idx = 0;
      } else {
        idx = uniqueGlyphs.length;
        uniqueGlyphs.push(normalized);
        glyphMap.set(normalized, idx);
      }
    }
    sequence.push(idx);
  }

  return {
    glyphs: uniqueGlyphs,
    customSequence: sequence,
    cellWidth: hasWide ? (isPreview ? 11 : 13) : baseCellW,
    cellHeight: hasWide ? (isPreview ? 13 : 16) : baseCellH,
    fontSize: hasWide ? (isPreview ? 9 : 10.5) : baseFont,
  };
}

interface BuiltAtlas {
  readonly canvas: HTMLCanvasElement;
  readonly tileW: number;
  readonly tileH: number;
  readonly cols: number;
  readonly rows: number;
}

function buildGlyphAtlas(
  glyphs: readonly string[],
  cellWidth: number,
  cellHeight: number,
  fontSize: number,
  dpr: number,
  ownerDoc: Document,
): BuiltAtlas {
  const tileW = Math.max(4, Math.round(cellWidth * dpr));
  const tileH = Math.max(4, Math.round(cellHeight * dpr));
  const rows = Math.max(1, Math.ceil(glyphs.length / ATLAS_COLS));
  const canvas = ownerDoc.createElement("canvas");
  canvas.width = ATLAS_COLS * tileW;
  canvas.height = rows * tileH;

  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#ffffff";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = `500 ${(fontSize * dpr).toFixed(2)}px ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, "PingFang SC", "Noto Sans CJK SC", monospace`;

    for (let i = 0; i < glyphs.length; i += 1) {
      const ch = glyphs[i]!;
      if (!ch.trim()) continue;
      const gx = i % ATLAS_COLS;
      const gy = Math.floor(i / ATLAS_COLS);
      ctx.fillText(ch, (gx + 0.5) * tileW, (gy + 0.54) * tileH);
    }
  }

  return { canvas, tileW, tileH, cols: ATLAS_COLS, rows };
}

interface WebGlPipeline {
  readonly gl: WebGL2RenderingContext;
  readonly program: WebGLProgram;
  readonly vao: WebGLVertexArrayObject;
  readonly atlasTex: WebGLTexture;
  readonly cellTex: WebGLTexture;
  readonly uniforms: {
    uCanvasSize: WebGLUniformLocation | null;
    uGridSize: WebGLUniformLocation | null;
    uCellPixelSize: WebGLUniformLocation | null;
    uDpr: WebGLUniformLocation | null;
    uTileUvSize: WebGLUniformLocation | null;
    uInk: WebGLUniformLocation | null;
    uNebLobes: WebGLUniformLocation | null;
    uNebHues: WebGLUniformLocation | null;
    uSpec: WebGLUniformLocation | null;
    uAtlas: WebGLUniformLocation | null;
    uCells: WebGLUniformLocation | null;
  };
}

const VERTEX_SHADER_SOURCE = `#version 300 es
precision highp float;
void main() {
  vec2 p = vec2(
    float((gl_VertexID & 1) << 2) - 1.0,
    float((gl_VertexID & 2) << 1) - 1.0
  );
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER_SOURCE = `#version 300 es
precision highp float;

uniform vec2 uCanvasSize;
uniform ivec2 uGridSize;
uniform vec2 uCellPixelSize;
uniform float uDpr;
uniform vec2 uTileUvSize;
uniform vec3 uInk;
uniform vec4 uNebLobes[3];
uniform vec4 uNebHues;
uniform vec3 uSpec[4];
uniform sampler2D uAtlas;
uniform sampler2D uCells;

out vec4 fragColor;

vec3 sampleSpectrum(float u) {
  float wrapped = fract(u) * 4.0;
  int i0 = int(floor(wrapped)) & 3;
  int i1 = (i0 + 1) & 3;
  float f = fract(wrapped);
  return mix(uSpec[i0], uSpec[i1], f);
}

void main() {
  vec2 pos = vec2(gl_FragCoord.x, uCanvasSize.y - gl_FragCoord.y);
  ivec2 cell = ivec2(floor(pos / uCellPixelSize));
  if (cell.x < 0 || cell.y < 0 || cell.x >= uGridSize.x || cell.y >= uGridSize.y) {
    discard;
  }

  vec4 cellData = texelFetch(uCells, cell, 0);
  float cellAlpha = cellData.g;
  if (cellAlpha <= 0.002) {
    discard;
  }

  int glyphIdx = int(floor(cellData.r * 255.0 + 0.5));
  int gx = glyphIdx & 15;
  int gy = glyphIdx >> 4;
  vec2 inCellUv = (pos - vec2(cell) * uCellPixelSize) / uCellPixelSize;
  vec2 atlasUv = (vec2(float(gx), float(gy)) + clamp(inCellUv, 0.001, 0.999)) * uTileUvSize;
  float cov = texture(uAtlas, atlasUv).a;
  if (cov <= 0.002) {
    discard;
  }

  float waveMix = cellData.b;
  float packed = floor(cellData.a * 255.0 + 0.5);
  float level = floor(packed / 32.0);
  float prismAmt = level / 7.0;
  float waveHue = (packed - level * 32.0) / 32.0;

  vec2 screenPt = pos / max(1.0, uDpr);
  vec3 nebAcc = vec3(0.0);
  float nebWt = 0.0;

  for (int i = 0; i < 3; i++) {
    vec4 nb = uNebLobes[i];
    vec2 nr = screenPt - nb.xy;
    float d = length(nr);
    if (d < nb.z) {
      float rNorm = d / max(1.0, nb.z);
      float u = 1.0 - rNorm;
      float s = u * u * (3.0 - 2.0 * u);
      float wi = s * (0.30 + 0.70 * s) * nb.w;
      float angleTurn = atan(nr.y, nr.x) * 0.15915494309189535;
      float nh = (i == 0 ? uNebHues.x : (i == 1 ? uNebHues.y : uNebHues.z));
      nebAcc += sampleSpectrum(nh + angleTurn * 0.22 - rNorm * 0.26) * wi;
      nebWt += wi;
    }
  }

  vec3 nebColor = nebWt > 0.001 ? (nebAcc / nebWt) : uSpec[0];
  vec3 quietRgb = mix(uInk, nebColor, clamp(uNebHues.w, 0.0, 1.0));
  vec3 waveRgb = mix(nebColor, sampleSpectrum(waveHue), prismAmt);
  vec3 rgb = mix(quietRgb, waveRgb, waveMix);

  float finalAlpha = clamp(cov * cellAlpha, 0.0, 1.0);
  fragColor = vec4(rgb * finalAlpha, finalAlpha);
}
`;

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function createWebGlPipeline(canvas: HTMLCanvasElement): WebGlPipeline | null {
  let gl: WebGL2RenderingContext | null = null;
  try {
    gl = canvas.getContext("webgl2", {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      preserveDrawingBuffer: true,
    });
  } catch {
    return null;
  }
  if (!gl) return null;

  const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SOURCE);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SOURCE);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }

  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);

  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }

  const vao = gl.createVertexArray();
  const atlasTex = gl.createTexture();
  const cellTex = gl.createTexture();
  if (!vao || !atlasTex || !cellTex) {
    if (vao) gl.deleteVertexArray(vao);
    if (atlasTex) gl.deleteTexture(atlasTex);
    if (cellTex) gl.deleteTexture(cellTex);
    gl.deleteProgram(program);
    return null;
  }

  gl.bindTexture(gl.TEXTURE_2D, atlasTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  gl.bindTexture(gl.TEXTURE_2D, cellTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  return {
    gl,
    program,
    vao,
    atlasTex,
    cellTex,
    uniforms: {
      uCanvasSize: gl.getUniformLocation(program, "uCanvasSize"),
      uGridSize: gl.getUniformLocation(program, "uGridSize"),
      uCellPixelSize: gl.getUniformLocation(program, "uCellPixelSize"),
      uDpr: gl.getUniformLocation(program, "uDpr"),
      uTileUvSize: gl.getUniformLocation(program, "uTileUvSize"),
      uInk: gl.getUniformLocation(program, "uInk"),
      uNebLobes: gl.getUniformLocation(program, "uNebLobes"),
      uNebHues: gl.getUniformLocation(program, "uNebHues"),
      uSpec: gl.getUniformLocation(program, "uSpec"),
      uAtlas: gl.getUniformLocation(program, "uAtlas"),
      uCells: gl.getUniformLocation(program, "uCells"),
    },
  };
}

function readingMaskAt(
  px: number,
  py: number,
  width: number,
  height: number,
  mode: AsciiMatrixMode,
): number {
  if (mode === "preview") {
    const topFade = 0.72 + 0.28 * smooth01(py / Math.max(24, height * 0.35));
    return topFade;
  }

  if (mode === "draft") {
    const rx = Math.max(120, Math.min(width * 0.34, 290));
    const ry = Math.max(80, Math.min(height * 0.24, 150));
    const dx = (px - width * 0.5) / rx;
    const dy = (py - height * 0.4) / ry;
    const d = Math.hypot(dx, dy);
    return 0.18 + 0.82 * smooth01((d - 0.55) / 0.75);
  }

  const distX = Math.abs(px - width * 0.5);
  const laneHalf = Math.min(width * 0.38, 390);
  const laneMask = 0.2 + 0.8 * smooth01((distX - laneHalf * 0.48) / (laneHalf * 0.72));
  const topFade = smooth01(py / 42);
  return laneMask * (0.35 + 0.65 * topFade);
}

function evaluateNebulaColor(
  sx: number,
  sy: number,
  nebula: NebulaUniforms,
  stops: readonly RgbTriple[],
  ink: RgbTriple,
  waveMix: number,
  prismAmt: number,
  waveHue: number,
  out: [number, number, number],
): void {
  let accR = 0;
  let accG = 0;
  let accB = 0;
  let totalWeight = 0;
  const specTmp: [number, number, number] = [0, 0, 0];

  for (let i = 0; i < 3; i += 1) {
    const nb = nebula.lobes[i]!;
    const dx = sx - nb[0];
    const dy = sy - nb[1];
    const d = Math.hypot(dx, dy);
    if (d < nb[2]) {
      const rNorm = d / Math.max(1, nb[2]);
      const u = 1 - rNorm;
      const s = u * u * (3 - 2 * u);
      const wi = s * (0.3 + 0.7 * s) * nb[3];
      const angleTurn = Math.atan2(dy, dx) * 0.15915494309189535;
      const baseHue = nebula.hueBases[i] ?? 0;
      sampleCyclicSpectrumRgb(stops, baseHue + angleTurn * 0.22 - rNorm * 0.26, specTmp);
      accR += specTmp[0] * wi;
      accG += specTmp[1] * wi;
      accB += specTmp[2] * wi;
      totalWeight += wi;
    }
  }

  const nebR = totalWeight > 0.001 ? accR / totalWeight : stops[0]![0];
  const nebG = totalWeight > 0.001 ? accG / totalWeight : stops[0]![1];
  const nebB = totalWeight > 0.001 ? accB / totalWeight : stops[0]![2];
  const tint = clamp01(nebula.hueBases[3]);

  const quietR = ink[0] + (nebR - ink[0]) * tint;
  const quietG = ink[1] + (nebG - ink[1]) * tint;
  const quietB = ink[2] + (nebB - ink[2]) * tint;

  sampleCyclicSpectrumRgb(stops, waveHue, specTmp);
  const waveR = nebR + (specTmp[0] - nebR) * prismAmt;
  const waveG = nebG + (specTmp[1] - nebG) * prismAmt;
  const waveB = nebB + (specTmp[2] - nebB) * prismAmt;

  out[0] = Math.round(quietR + (waveR - quietR) * waveMix);
  out[1] = Math.round(quietG + (waveG - quietG) * waveMix);
  out[2] = Math.round(quietB + (waveB - quietB) * waveMix);
}

export function createAsciiMatrixSession(opts: {
  readonly canvas: HTMLCanvasElement;
  readonly pattern: ChatAsciiMatrixPattern;
  readonly text: string;
  readonly opacity: number;
  readonly mode: AsciiMatrixMode;
}): AsciiMatrixSession {
  const { canvas } = opts;
  let pattern = opts.pattern;
  let text = opts.text;
  let opacity = opts.opacity;
  let mode = opts.mode;

  const ownerDoc = canvas.ownerDocument;
  let inkTheme = resolveAsciiThemeInk(canvas);
  let width = 0;
  let height = 0;
  let dpr = 1;
  let columns = 0;
  let rows = 0;
  let spec = buildGlyphSpec(pattern, text, mode);
  let atlas: BuiltAtlas | null = null;
  let waveField: AsciiWaveField | null = null;
  let cellGlyphs = new Uint8Array(0);
  let cellMasks = new Float32Array(0);
  let cellClouds = new Float32Array(0);
  let cellTexData = new Uint8Array(0);
  let nebula = computeNebulaLobes(1, 1, pattern, mode);

  const webgl = createWebGlPipeline(canvas);
  const ctx2d = webgl ? null : canvas.getContext("2d");

  const uploadAtlas = () => {
    atlas = buildGlyphAtlas(
      spec.glyphs,
      spec.cellWidth,
      spec.cellHeight,
      spec.fontSize,
      dpr,
      ownerDoc,
    );
    if (webgl) {
      const { gl } = webgl;
      gl.bindTexture(gl.TEXTURE_2D, webgl.atlasTex);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlas.canvas);
    }
  };

  const rebuildGrid = () => {
    if (width <= 0 || height <= 0) return;

    spec = buildGlyphSpec(pattern, text, mode);
    const win = ownerDoc.defaultView;
    dpr = Math.min(2, Math.max(1, win?.devicePixelRatio || 1));

    const pw = Math.max(1, Math.round(width * dpr));
    const ph = Math.max(1, Math.round(height * dpr));
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }

    uploadAtlas();

    columns = Math.max(4, Math.ceil(width / spec.cellWidth));
    rows = Math.max(4, Math.ceil(height / spec.cellHeight));
    const total = columns * rows;

    cellGlyphs = new Uint8Array(total);
    cellMasks = new Float32Array(total);
    cellClouds = new Float32Array(total);
    cellTexData = new Uint8Array(total * 4);
    waveField = createAsciiWaveField(columns, rows, spec.cellWidth, spec.cellHeight);
    nebula = computeNebulaLobes(width, height, pattern, mode);

    const customSeq = spec.customSequence;
    const seqLen = customSeq ? customSeq.length : 0;

    for (let r = 0; r < rows; r += 1) {
      const py = (r + 0.5) * spec.cellHeight;
      for (let c = 0; c < columns; c += 1) {
        const px = (c + 0.5) * spec.cellWidth;
        const idx = r * columns + c;

        if (customSeq && seqLen > 0) {
          cellGlyphs[idx] = customSeq[(c + r * 5) % seqLen] ?? 0;
        } else {
          const isDigit = hash2(c * 3 + 11, r * 5 + 29) < 0.3;
          const poolSelect = hash2(c * 7 + 41, r * 11 + 67);
          const glyphIndex = isDigit
            ? Math.floor(poolSelect * 10)
            : 10 + Math.floor(poolSelect * 52);
          cellGlyphs[idx] = glyphIndex;
        }

        cellMasks[idx] = readingMaskAt(px, py, width, height, mode);
        cellClouds[idx] = cloudClear(px, py, pattern) * patchClear(px, py);
      }
    }
  };

  const fillCellBuffer = (): {
    readonly stops: readonly RgbTriple[];
    readonly intensity: number;
  } => {
    const stops = inkTheme.isDark
      ? MATRIX_SPECTRUM_STOPS[pattern].dark
      : MATRIX_SPECTRUM_STOPS[pattern].light;
    const intensity = intensityFromOpacity(opacity);
    const customBoost = spec.customSequence !== null ? 1.18 : 1;
    const baseIdleAlpha = (inkTheme.isDark ? 0.21 : 0.27) * intensity * customBoost;
    const total = columns * rows;

    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < columns; c += 1) {
        const idx = r * columns + c;
        const cloud = cellClouds[idx]!;
        const mask = cellMasks[idx]!;
        const restAlpha = baseIdleAlpha * cloud * mask;

        const h = waveField ? Math.abs(waveField.curr[idx]!) : 0;
        const glow = waveField ? waveField.afterglow[idx]! : 0;
        let slopeMag = 0;
        let slopeAngle = 0.5;

        if (waveField && (h > 0.002 || glow > 0.005)) {
          const [dhdx, dhdy] = waveField.slopeAt(c, r);
          slopeMag = Math.hypot(dhdx, dhdy) * spec.cellWidth;
          if (slopeMag > 0.001) {
            slopeAngle = Math.atan2(dhdy, dhdx) * 0.15915494309189535 + 0.5;
          }
        }

        const waveEnergy = clamp01(h * 3.6 + slopeMag * 12);
        const waveMix = clamp01(Math.max(waveEnergy * 0.92, glow * 0.48));
        const waveBoost = (waveEnergy * 0.55 + glow * 0.22) * intensity * (0.45 + 0.55 * mask);
        const finalAlpha = clamp01(restAlpha + waveBoost);

        const prismAmt = clamp01(0.55 + waveEnergy * 0.45);
        const level = Math.round(prismAmt * 7);
        const wrappedHue = (((slopeAngle + h * 0.35) % 1) + 1) % 1;
        const hueIdx = Math.min(31, Math.floor(wrappedHue * 32));
        const packed = Math.min(255, level * 32 + hueIdx);

        const outIdx = idx * 4;
        cellTexData[outIdx] = cellGlyphs[idx]!;
        cellTexData[outIdx + 1] = Math.round(finalAlpha * 255);
        cellTexData[outIdx + 2] = Math.round(waveMix * 255);
        cellTexData[outIdx + 3] = packed;
      }
    }

    if (total === 0) {
      return { stops, intensity };
    }
    return { stops, intensity };
  };

  const drawWebGl = (stops: readonly RgbTriple[]) => {
    if (!webgl || !atlas) return;
    const { gl, program, vao, uniforms } = webgl;

    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.disable(gl.BLEND);
    gl.useProgram(program);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, webgl.atlasTex);
    gl.uniform1i(uniforms.uAtlas, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, webgl.cellTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      columns,
      rows,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      cellTexData,
    );
    gl.uniform1i(uniforms.uCells, 1);

    gl.uniform2f(uniforms.uCanvasSize, canvas.width, canvas.height);
    gl.uniform2i(uniforms.uGridSize, columns, rows);
    gl.uniform2f(uniforms.uCellPixelSize, spec.cellWidth * dpr, spec.cellHeight * dpr);
    gl.uniform1f(uniforms.uDpr, dpr);
    gl.uniform2f(uniforms.uTileUvSize, 1 / atlas.cols, 1 / atlas.rows);
    gl.uniform3f(uniforms.uInk, inkTheme.fg[0] / 255, inkTheme.fg[1] / 255, inkTheme.fg[2] / 255);

    const lobes = nebula.lobes;
    gl.uniform4fv(
      uniforms.uNebLobes,
      new Float32Array([
        lobes[0][0],
        lobes[0][1],
        lobes[0][2],
        lobes[0][3],
        lobes[1][0],
        lobes[1][1],
        lobes[1][2],
        lobes[1][3],
        lobes[2][0],
        lobes[2][1],
        lobes[2][2],
        lobes[2][3],
      ]),
    );
    gl.uniform4f(
      uniforms.uNebHues,
      nebula.hueBases[0],
      nebula.hueBases[1],
      nebula.hueBases[2],
      nebula.hueBases[3],
    );

    gl.uniform3fv(
      uniforms.uSpec,
      new Float32Array([
        stops[0]![0] / 255,
        stops[0]![1] / 255,
        stops[0]![2] / 255,
        stops[1]![0] / 255,
        stops[1]![1] / 255,
        stops[1]![2] / 255,
        stops[2]![0] / 255,
        stops[2]![1] / 255,
        stops[2]![2] / 255,
        stops[3]![0] / 255,
        stops[3]![1] / 255,
        stops[3]![2] / 255,
      ]),
    );

    gl.bindVertexArray(vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
  };

  const drawCanvas2d = (stops: readonly RgbTriple[]) => {
    if (!ctx2d || width <= 0 || height <= 0) return;

    ctx2d.save();
    ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx2d.clearRect(0, 0, width, height);
    ctx2d.textAlign = "center";
    ctx2d.textBaseline = "middle";
    ctx2d.font = `500 ${spec.fontSize}px ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace`;

    const colorTmp: [number, number, number] = [0, 0, 0];

    for (let r = 0; r < rows; r += 1) {
      const py = (r + 0.5) * spec.cellHeight;
      for (let c = 0; c < columns; c += 1) {
        const idx = r * columns + c;
        const outIdx = idx * 4;
        const alpha = (cellTexData[outIdx + 1] ?? 0) / 255;
        if (alpha <= 0.008) continue;

        const ch = spec.glyphs[cellTexData[outIdx] ?? 0] ?? "";
        if (!ch.trim()) continue;

        const px = (c + 0.5) * spec.cellWidth;
        const waveMix = (cellTexData[outIdx + 2] ?? 0) / 255;
        const packed = cellTexData[outIdx + 3] ?? 0;
        const level = Math.floor(packed / 32);
        const prismAmt = level / 7;
        const waveHue = (packed - level * 32) / 32;

        evaluateNebulaColor(
          px,
          py,
          nebula,
          stops,
          inkTheme.fg,
          waveMix,
          prismAmt,
          waveHue,
          colorTmp,
        );

        ctx2d.fillStyle = `rgba(${colorTmp[0]}, ${colorTmp[1]}, ${colorTmp[2]}, ${alpha.toFixed(3)})`;
        ctx2d.fillText(ch, px, py);
      }
    }

    ctx2d.restore();
  };

  const draw = () => {
    if (width <= 0 || height <= 0 || columns <= 0 || rows <= 0) return;
    const { stops } = fillCellBuffer();
    if (webgl) {
      drawWebGl(stops);
    } else {
      drawCanvas2d(stops);
    }
  };

  const resize = (nextWidth: number, nextHeight: number) => {
    const cleanW = Math.max(0, Math.floor(nextWidth));
    const cleanH = Math.max(0, Math.floor(nextHeight));
    if (cleanW === width && cleanH === height && waveField !== null) return;
    width = cleanW;
    height = cleanH;
    rebuildGrid();
    draw();
  };

  const updateConfig = (next: {
    readonly pattern: ChatAsciiMatrixPattern;
    readonly text: string;
    readonly opacity: number;
    readonly mode: AsciiMatrixMode;
  }) => {
    const gridChanged =
      next.pattern !== pattern ||
      next.mode !== mode ||
      (next.pattern === "custom" && next.text !== text);
    pattern = next.pattern;
    text = next.text;
    opacity = next.opacity;
    mode = next.mode;

    if (gridChanged) {
      rebuildGrid();
    }
    draw();
  };

  const refreshTheme = () => {
    inkTheme = resolveAsciiThemeInk(canvas);
    draw();
  };

  const disturbAtPixel = (x: number, y: number) => {
    waveField?.disturbAtPixel(x, y);
  };

  const disturbRelative = (nx: number, ny: number) => {
    if (!waveField || width <= 0 || height <= 0) return;
    waveField.disturbAtPixel(clamp01(nx) * width, clamp01(ny) * height);
  };

  const step = (dtSeconds: number): boolean => {
    if (!waveField) return false;
    return waveField.step(dtSeconds);
  };

  const isBusy = (): boolean => waveField?.isBusy() ?? false;

  const dispose = () => {
    if (webgl) {
      const { gl } = webgl;
      gl.deleteVertexArray(webgl.vao);
      gl.deleteTexture(webgl.atlasTex);
      gl.deleteTexture(webgl.cellTex);
      gl.deleteProgram(webgl.program);
    }
    waveField = null;
    atlas = null;
  };

  return {
    resize,
    draw,
    step,
    disturbAtPixel,
    disturbRelative,
    isBusy,
    updateConfig,
    refreshTheme,
    dispose,
  };
}
