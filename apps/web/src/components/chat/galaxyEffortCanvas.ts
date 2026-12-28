// Adapted from the Stardust r5 galaxy effort band (MIT).
import { observeResize } from "../../lib/observeResize";
import { GALAXY_STAR_PATH } from "./galaxyEffortLevels";

type Rgb = readonly [number, number, number];

interface PaletteStop {
  readonly g: Rgb;
  readonly c: Rgb;
  readonly dk: number;
}

interface ResolvedPalette {
  readonly g: Rgb;
  readonly c: Rgb;
  readonly dk: number;
  readonly add: GlobalCompositeOperation;
}

interface BurstSpec {
  readonly e: number;
  readonly waves: number;
  readonly span: number;
  readonly wa: number;
  readonly wlife: number;
  readonly flash: number;
  readonly fdec: number;
  readonly parts: number;
  readonly pv: number;
  readonly psz: number;
  readonly shake: number;
  readonly boost: number;
  readonly nova: number;
}

interface LadderParams {
  readonly up: boolean;
  readonly e: number;
  readonly omega: number;
  readonly zeta: number;
  readonly tauTail: number;
  readonly lmax: number;
  readonly tailMul: number;
  readonly dens: number;
  readonly decay: number;
}

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  age: number;
  r: number;
  a: number;
}

interface Wave {
  x: number;
  t0: number;
  life: number;
  a: number;
  span: number;
  e: number;
  w: number;
}

interface Arrival {
  tgt: number;
  dir: number;
  L: LadderParams;
  v: number;
  up: boolean;
  t0: number | null;
  done?: boolean;
}

interface WarpStreak {
  dir: number;
  r: number;
  yo: number;
  v: number;
  l: number;
  tint: number;
  w: number;
}

interface SimState {
  x: number;
  vx: number;
  tx: number;
  tail: number;
  tailDir: number;
  t: number;
  lvf: number;
  parts: Particle[];
  waves: Wave[];
  arrivals: Arrival[];
  flash: { t0: number; amp: number; dec: number } | null;
  glow: number;
  surge: number;
  shake: number;
  boost: number;
  nova: { t0: number; k: number; life: number } | null;
  cur: LadderParams;
  emit: number;
  warp: WarpStreak[];
  lastArrive?: number;
}

interface SpriteSet {
  streak: HTMLCanvasElement[][][];
  core: HTMLCanvasElement;
  comet: HTMLCanvasElement;
}

const STAR = typeof Path2D === "undefined" ? null : new Path2D(GALAXY_STAR_PATH);

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const sstep = (a: number, b: number, x: number) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

const BH = 32;
const PX = 6;
const PY = 2;
const IDLE_STOP_MS = 2000;

const CURVE = {
  sr: [0.35, 1, 2.6, 4.6, 6.8] as const,
  ar: [0.5, 1, 1.8, 2.5, 3.6] as const,
  warp: {
    n: [0, 0, 0, 12, 26] as const,
    spd: [0, 0, 0, 195, 540] as const,
    len: [0, 0, 0, 0.44, 0.73] as const,
    a: [0, 0, 0, 0.36, 0.48] as const,
  },
};

const interp = (arr: readonly number[], f: number) => {
  const i = clamp(Math.floor(f), 0, 3);
  const t = clamp(f - i, 0, 1);
  return lerp(arr[i]!, arr[Math.min(4, i + 1)]!, t);
};

const PAL: Readonly<Record<"dark" | "light", readonly PaletteStop[]>> = {
  dark: [
    { g: [110, 120, 255], c: [200, 205, 255], dk: 1 },
    { g: [125, 115, 255], c: [220, 214, 255], dk: 1 },
    { g: [150, 110, 255], c: [235, 225, 255], dk: 1 },
    { g: [195, 120, 255], c: [246, 236, 255], dk: 1 },
    { g: [232, 160, 255], c: [255, 252, 255], dk: 1 },
  ],
  light: [
    { g: [91, 75, 224], c: [150, 138, 255], dk: 0 },
    { g: [91, 75, 224], c: [150, 138, 255], dk: 0 },
    { g: [205, 190, 255], c: [248, 242, 255], dk: 1 },
    { g: [225, 165, 255], c: [252, 242, 255], dk: 1 },
    { g: [255, 195, 255], c: [255, 252, 255], dk: 1 },
  ],
};

const TINTS: readonly (readonly Rgb[])[] = [
  [
    [120, 150, 255],
    [190, 120, 255],
    [235, 225, 255],
  ],
  [
    [255, 255, 255],
    [225, 175, 255],
    [165, 195, 255],
  ],
];

const BURST: Readonly<Record<number, BurstSpec>> = {
  1: {
    e: 0.25,
    waves: 1,
    span: 0.55,
    wa: 0.36,
    wlife: 0.26,
    flash: 0.11,
    fdec: 0.12,
    parts: 10,
    pv: 70,
    psz: 1.0,
    shake: 0,
    boost: 0,
    nova: 0.2,
  },
  2: {
    e: 0.5,
    waves: 1,
    span: 1.0,
    wa: 0.6,
    wlife: 0.3,
    flash: 0.22,
    fdec: 0.14,
    parts: 22,
    pv: 110,
    psz: 1.2,
    shake: 0,
    boost: 0,
    nova: 0.45,
  },
  3: {
    e: 0.78,
    waves: 2,
    span: 1.0,
    wa: 0.64,
    wlife: 0.34,
    flash: 0.28,
    fdec: 0.17,
    parts: 28,
    pv: 135,
    psz: 1.25,
    shake: 0.35,
    boost: 0.85,
    nova: 0.55,
  },
  4: {
    e: 1.0,
    waves: 2,
    span: 1.05,
    wa: 0.72,
    wlife: 0.4,
    flash: 0.46,
    fdec: 0.17,
    parts: 38,
    pv: 175,
    psz: 1.4,
    shake: 0.65,
    boost: 1.9,
    nova: 0.74,
  },
};

const DOWN: BurstSpec = {
  e: 0.14,
  waves: 1,
  span: 0.4,
  wa: 0.2,
  wlife: 0.22,
  flash: 0,
  fdec: 0.1,
  parts: 4,
  pv: 45,
  psz: 0.8,
  shake: 0,
  boost: 0,
  nova: 0,
};

function rng(seed: number): () => number {
  let state = seed;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function ladder(k: number, up: boolean, kFrom: number): LadderParams {
  if (up) {
    const e = 0.28 + 0.72 * k;
    const soft = sstep(0.64, 1, e);
    return {
      up,
      e,
      omega: 14 + 16 * e,
      zeta: 1 - 0.3 * e,
      tauTail: 0.06 + 0.1 * e,
      lmax: 24 + 96 * e,
      tailMul: 1 - 0.24 * soft,
      dens: (0.01 + 0.05 * e) * (1 - 0.38 * soft),
      decay: 0.12 + 0.12 * e,
    };
  }
  return {
    up,
    e: 0.18 + 0.2 * kFrom,
    omega: 21,
    zeta: 1,
    tauTail: 0.07,
    lmax: 40,
    tailMul: 0.4,
    dens: 0,
    decay: 0.1,
  };
}

export class GalaxyEffortCanvas {
  private readonly host: HTMLElement;
  private readonly doc: Document;
  private readonly win: Window;
  private readonly stage: HTMLElement;
  private readonly chEl: HTMLElement;
  private readonly cv: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly bh = BH;
  private readonly PX = PX;
  private readonly PY = PY;
  private readonly H = BH + 12;
  private readonly PADE = BH * 0.6 + 3;
  private dark: boolean;
  private readonly motion: MediaQueryList | null;
  private readonly stopResize: () => void;
  private readonly io: IntersectionObserver | null;

  private v: number;
  private k = 0;
  private vis = true;
  private idleAt: number;
  private idleStopped = false;
  private rate: { star: number; aur: number };
  private appliedRate: { star: number; aur: number } = { star: -1, aur: -1 };
  private anims: Array<readonly [Animation, string]> | null = null;
  private raf: number | undefined;
  private last = 0;
  private W = 200;
  private CW = 212;
  private CH = 48;
  private dpr = 1;
  private x0 = 28;
  private x1 = 184;
  private cy = 24;
  private bandClip: Path2D | null = null;
  private xs: number[] = [];
  private S!: SimState;
  private _R: () => number = rng(7);
  private spr: SpriteSet | null = null;
  private _sk = false;
  private destroyed = false;

  constructor(host: HTMLElement, level: number) {
    this.host = host;
    this.doc = host.ownerDocument;
    this.win = this.doc.defaultView ?? window;
    const stage = host.querySelector<HTMLElement>("[data-gx-stage]");
    const chEl = host.querySelector<HTMLElement>("[data-gx-ch]");
    const cv = host.querySelector<HTMLCanvasElement>("canvas");
    if (!stage || !chEl || !cv) {
      throw new Error("Galaxy slider host is missing required stage, band, or canvas elements");
    }
    this.stage = stage;
    this.chEl = chEl;
    this.cv = cv;
    this.ctx = cv.getContext("2d");
    this.v = clamp(level, 0, 4);
    this.dark = host.dataset.mode === "dark";
    this.idleAt = this.now() + IDLE_STOP_MS;
    this.motion =
      typeof this.win.matchMedia === "function"
        ? this.win.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    this.rate = { star: CURVE.sr[this.v]!, aur: CURVE.ar[this.v]! };
    this.stopResize = observeResize(this.stage, () => {
      if (this.stage.clientWidth && Math.round(this.stage.clientWidth) !== this.W) {
        this.layout();
      }
    });
    if (typeof IntersectionObserver === "function") {
      const observer = new IntersectionObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        this.vis = entry.isIntersecting;
        this.sync();
      });
      observer.observe(host);
      this.io = observer;
    } else {
      this.io = null;
    }
    this.doc.addEventListener("visibilitychange", this.sync);
    this.motion?.addEventListener("change", this.sync);
    this.layout();
    this.sync();
  }

  private now(): number {
    return this.win.performance?.now() ?? performance.now();
  }

  private isReducedMotion(): boolean {
    return this.motion?.matches === true;
  }

  isRunning(): boolean {
    return this.raf !== undefined;
  }

  sync = () => {
    if (this.destroyed) return;
    const visible = this.vis && !this.doc.hidden;
    const reduced = this.isReducedMotion();
    if (reduced) {
      this.idleStopped = true;
      this.cancelFrame();
      this.jump(this.v);
      this.syncCssMotion();
      return;
    }
    if (!visible) {
      this.cancelFrame();
      this.syncCssMotion();
      return;
    }
    this.syncCssMotion();
    this.kick();
  };

  private cancelFrame() {
    if (this.raf !== undefined) {
      this.win.cancelAnimationFrame(this.raf);
      this.raf = undefined;
    }
  }

  private syncCssMotion() {
    const paused = !this.vis || this.doc.hidden || this.isReducedMotion() || this.idleStopped;
    this.host.dataset.gxPaused = paused ? "true" : "false";
  }

  setAppearance(dark: boolean) {
    if (this.destroyed || this.dark === dark) return;
    this.dark = dark;
    this.draw();
  }

  wake() {
    if (this.destroyed || this.isReducedMotion()) return;
    this.idleAt = this.now() + IDLE_STOP_MS;
    this.idleStopped = false;
    this.sync();
  }

  destroy() {
    this.destroyed = true;
    this.cancelFrame();
    this.stopResize();
    this.io?.disconnect();
    this.doc.removeEventListener("visibilitychange", this.sync);
    this.motion?.removeEventListener("change", this.sync);
  }

  layout() {
    const { PX, PY, H, PADE } = this;
    this.W = Math.round(this.stage.clientWidth) || 176;
    const W = this.W;
    const dpr = Math.max(1, Math.min(3, this.win.devicePixelRatio || 1));
    this.dpr = dpr;
    this.CW = W + PX * 2;
    this.CH = H + PY * 2;
    this.cv.width = Math.round(this.CW * dpr);
    this.cv.height = Math.round(this.CH * dpr);
    this.cv.style.cssText = `width:${this.CW}px;height:${this.CH}px;left:${-PX}px;top:${-PY}px`;
    this.x0 = PX + PADE;
    this.x1 = PX + W - PADE;
    this.cy = PY + H / 2;
    const clipRadius = this.bh / 2 - 0.5;
    if (typeof Path2D !== "undefined") {
      this.bandClip = new Path2D();
      this.bandClip.roundRect(PX + 0.5, this.cy - clipRadius, W - 1, clipRadius * 2, clipRadius);
    }
    this.xs = [0, 1, 2, 3, 4].map((i) => this.x0 + (i * (this.x1 - this.x0)) / 4);
    this.k = this.v / 4;
    this.S = {
      x: this.xs[this.v]!,
      vx: 0,
      tx: this.xs[this.v]!,
      tail: 0,
      tailDir: 1,
      t: 0,
      lvf: this.v,
      parts: [],
      waves: [],
      arrivals: [],
      flash: null,
      glow: 0,
      surge: 0,
      shake: 0,
      boost: 0,
      nova: null,
      cur: ladder(this.k, true, 0),
      emit: 0,
      warp: [],
    };
    this._R = rng(7 + this.v);
    for (let i = 0; i < CURVE.warp.n[4]; i += 1) {
      this.S.warp.push(this.newWarp(true, this._R));
    }
    this.prepareSprites();
    this.draw();
    this.applyRates();
  }

  private newWarp(init: boolean, R: () => number): WarpStreak {
    const W = this.W;
    return {
      dir: R() < 0.8 ? -1 : 1,
      r: init ? R() * W * 0.85 : 1 + R() * 5,
      yo: (R() * 2 - 1) * (this.bh / 2 - 5) * (0.4 + 0.6 * R()),
      v: 0.55 + R() * 0.9,
      l: 0.55 + R() * 0.9,
      tint: (R() * 3) | 0,
      w: 0.75 + R() * 0.7,
    };
  }

  private prepareSprites() {
    if (this.spr || !this.ctx) return;
    const mk = (
      w: number,
      h: number,
      fn: (c: CanvasRenderingContext2D, w: number, h: number) => void,
    ) => {
      const c = this.doc.createElement("canvas");
      c.width = w;
      c.height = h;
      const context = c.getContext("2d");
      if (context) fn(context, w, h);
      return c;
    };
    const streak: HTMLCanvasElement[][][] = [];
    for (const lv of [0, 1] as const) {
      streak[lv] = TINTS[lv]!.map((tn) =>
        [0, 1].map((dir) =>
          mk(96, 8, (c, w, h) => {
            const g = c.createLinearGradient(dir ? 0 : w, 0, dir ? w : 0, 0);
            g.addColorStop(0, this.rgba(tn, 0));
            g.addColorStop(0.48, this.rgba(tn, 0.26));
            g.addColorStop(0.82, this.rgba(tn, 0.74));
            g.addColorStop(1, this.rgba(tn, 0));
            c.fillStyle = g;
            c.fillRect(0, 0, w, h);
            c.globalCompositeOperation = "destination-in";
            const fade = c.createLinearGradient(0, 0, 0, h);
            fade.addColorStop(0, "transparent");
            fade.addColorStop(0.5, "black");
            fade.addColorStop(1, "transparent");
            c.fillStyle = fade;
            c.fillRect(0, 0, w, h);
          }),
        ),
      );
    }
    const core = mk(128, 128, (c, w, h) => {
      const g = c.createRadialGradient(64, 64, 0, 64, 64, 64);
      g.addColorStop(0, "rgba(255,250,255,1)");
      g.addColorStop(0.22, "rgba(240,215,255,.7)");
      g.addColorStop(0.55, "rgba(200,150,255,.26)");
      g.addColorStop(1, "rgba(180,120,255,0)");
      c.fillStyle = g;
      c.fillRect(0, 0, w, h);
    });
    const comet = mk(64, 6, (c, w) => {
      const g = c.createLinearGradient(0, 0, w, 0);
      g.addColorStop(0, "rgba(255,255,255,0)");
      g.addColorStop(0.85, "rgba(255,255,255,.55)");
      g.addColorStop(1, "rgba(255,255,255,1)");
      c.fillStyle = g;
      c.fillRect(0, 1.5, w, 3);
    });
    this.spr = { streak, core, comet };
  }

  private pal(f: number): ResolvedPalette {
    const P = PAL[this.dark ? "dark" : "light"];
    const i = clamp(Math.floor(f), 0, 3);
    const t = clamp(f - i, 0, 1);
    const a = P[i]!;
    const b = P[Math.min(4, i + 1)]!;
    const mix = (x: Rgb, y: Rgb): Rgb => [
      lerp(x[0], y[0], t),
      lerp(x[1], y[1], t),
      lerp(x[2], y[2], t),
    ];
    const dk = lerp(a.dk, b.dk, t);
    return {
      g: mix(a.g, b.g),
      c: mix(a.c, b.c),
      dk,
      add: this.dark || dk > 0.5 ? "lighter" : "source-over",
    };
  }

  setValue(level: number) {
    if (this.destroyed) return;
    const v = clamp(level, 0, 4);
    if (v === this.v) return;
    const prev = this.v;
    const S = this.S;
    const up = v > prev;
    this.v = v;
    this.k = v / 4;
    if (this.isReducedMotion()) {
      this.idleStopped = true;
      this.cancelFrame();
      this.jump(v);
      this.syncCssMotion();
      return;
    }
    this.idleAt = this.now() + IDLE_STOP_MS;
    this.idleStopped = false;
    const L = ladder(this.k, up, prev / 4);
    S.cur = L;
    S.glow = 1;
    S.surge = L.e;
    S.arrivals.push({ tgt: this.xs[v]!, dir: up ? 1 : -1, L, v, up, t0: null });
    S.tx = this.xs[v]!;
    this.sync();
  }

  private clearFx() {
    const S = this.S;
    S.parts = [];
    S.waves = [];
    S.arrivals = [];
    S.flash = null;
    S.nova = null;
    S.glow = 0;
    S.surge = 0;
    S.shake = 0;
    S.boost = 0;
    S.tail = 0;
    this.applyShake(0, 0);
  }

  private arrive(a: Arrival) {
    const S = this.S;
    const R = this._R;
    const B = a.up ? (BURST[a.v] ?? DOWN) : DOWN;
    S.lastArrive = S.t;
    const x = S.x;
    const cy = this.cy;
    const cap = this.v >= 4 ? 150 : 110;
    for (let i = 0; i < B.parts; i += 1) {
      const ang = R() * Math.PI * 2;
      const sp = B.pv * (0.35 + R() * 1.05);
      S.parts.push({
        x: x + (R() - 0.5) * 2,
        y: cy + (R() - 0.5) * 3,
        vx: Math.cos(ang) * sp * 1.25,
        vy: Math.sin(ang) * sp * 0.55,
        life: 0.16 + R() * (0.14 + 0.1 * B.e),
        age: 0,
        r: (0.5 + R() * 0.7) * B.psz,
        a: a.up ? 1 : 0.55,
      });
    }
    if (S.parts.length > cap) S.parts.splice(0, S.parts.length - cap);
    for (let i = 0; i < B.waves; i += 1) {
      S.waves.push({
        x,
        t0: S.t + i * 0.075,
        life: B.wlife + i * 0.03,
        a: B.wa * (1 - i * 0.22),
        span: B.span,
        e: B.e,
        w: 1.2 + 1.8 * B.e,
      });
    }
    if (B.flash > 0) S.flash = { t0: S.t, amp: B.flash, dec: B.fdec };
    if (B.nova > 0) S.nova = { t0: S.t, k: B.nova, life: 0.36 };
    S.shake = Math.max(S.shake, B.shake);
    S.boost = Math.max(S.boost, B.boost);
  }

  private step(dt: number) {
    const S = this.S;
    const cur = S.cur;
    const R = this._R;
    const n = Math.max(1, Math.ceil(dt / (1 / 240)));
    const h = dt / n;
    const w = cur.omega;
    const z = cur.zeta;
    for (let i = 0; i < n; i += 1) {
      const a = w * w * (S.tx - S.x) - 2 * z * w * S.vx;
      S.vx += a * h;
      S.x += S.vx * h;
    }
    S.t += dt;
    if (Math.abs(S.vx) > 8) S.tailDir = Math.sign(S.vx);
    const lInst = Math.min(cur.lmax, Math.abs(S.vx) * cur.tauTail) * cur.tailMul;
    S.tail = Math.max(lInst, S.tail * Math.exp(-dt / (0.02 + cur.decay * 0.26)));
    if (S.tail < 3) S.tail = 0;
    S.glow *= Math.exp(-dt / (0.07 + 0.07 * cur.e));
    if (S.glow < 0.04) S.glow = 0;
    S.surge *= Math.exp(-dt / (0.1 + 0.06 * cur.e));
    if (S.surge < 0.05) S.surge = 0;
    for (const a of S.arrivals) {
      if (a.t0 === null) a.t0 = S.t;
      if (!a.done && ((S.x - a.tgt) * a.dir >= -1.6 || Math.abs(S.x - a.tgt) < 1.2)) {
        a.done = true;
        this.arrive(a);
      }
    }
    S.arrivals = S.arrivals.filter((a) => !a.done && S.t - (a.t0 ?? S.t) < 0.6);
    if (Math.abs(S.tx - S.x) < 0.5 && Math.abs(S.vx) < 8) S.arrivals = [];
    if (cur.up && Math.abs(S.vx) > 50 && cur.dens > 0) {
      S.emit += Math.abs(S.vx) * dt * cur.dens;
      while (S.emit >= 1) {
        S.emit -= 1;
        const dir = S.tailDir;
        S.parts.push({
          x: S.x - dir * R() * 4,
          y: this.cy + (R() - 0.5) * (2 + 3 * cur.e),
          vx: -dir * (24 + R() * 80 * cur.e),
          vy: (R() - 0.5) * (36 + 70 * cur.e),
          life: 0.14 + R() * 0.12 + 0.06 * cur.e,
          age: 0,
          r: 0.45 + R() * (0.6 + 0.5 * cur.e),
          a: 0.85,
        });
      }
    } else {
      S.emit = 0;
    }
    const dmp = Math.exp(-dt * 4.2);
    for (const p of S.parts) {
      p.age += dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vx *= dmp;
      p.vy *= dmp;
    }
    S.parts = S.parts.filter((p) => p.age < p.life && Math.abs(p.y - this.cy) < this.bh / 2 + 2);
    S.waves = S.waves.filter((r) => S.t - r.t0 < r.life);
    if (S.flash && S.t - S.flash.t0 > 0.65) S.flash = null;
    if (S.nova && S.t - S.nova.t0 > S.nova.life) S.nova = null;
    const df = this.v - S.lvf;
    S.lvf = Math.abs(df) < 0.004 ? this.v : S.lvf + df * (1 - Math.exp(-dt / 0.2));
    const kk = 1 - Math.exp(-dt / 0.22);
    const tr = { star: CURVE.sr[this.v]!, aur: CURVE.ar[this.v]! };
    for (const q of ["star", "aur"] as const) {
      const d = tr[q] - this.rate[q];
      this.rate[q] = Math.abs(d) < tr[q] * 0.01 ? tr[q] : this.rate[q] + d * kk;
    }
    const wp = this.warpP(S.lvf);
    if (wp.n > 0) {
      const boost = 1 + S.boost;
      const Wd = this.W;
      for (const p of S.warp) {
        p.r += wp.spd * p.v * (1 + p.r / 100) * boost * dt;
        if (p.r > Wd * 0.9 || Math.abs(p.yo * (1 + p.r / (Wd * 0.8))) > this.bh / 2 - 1.5) {
          Object.assign(p, this.newWarp(false, R));
        }
      }
    }
    S.boost *= Math.exp(-dt / 0.3);
    if (S.boost < 0.03) S.boost = 0;
    S.shake *= Math.exp(-dt / 0.05);
    if (S.shake < 0.05) S.shake = 0;
    if (S.shake > 0) {
      this.applyShake(Math.sin(S.t * 230) * S.shake, Math.cos(S.t * 170) * S.shake * 0.45);
    } else if (this._sk) {
      this.applyShake(0, 0);
    }
  }

  private applyShake(x: number, y: number) {
    const tf = x || y ? `translate(${x.toFixed(2)}px,${y.toFixed(2)}px)` : "";
    this.chEl.style.transform = tf;
    this.cv.style.transform = tf;
    this._sk = Boolean(tf);
  }

  private warpP(f: number) {
    return {
      n: Math.round(interp(CURVE.warp.n, f)),
      spd: interp(CURVE.warp.spd, f),
      len: interp(CURVE.warp.len, f),
      a: interp(CURVE.warp.a, f),
    };
  }

  private active(): boolean {
    const S = this.S;
    return Boolean(
      Math.abs(S.tx - S.x) > 0.25 ||
      Math.abs(S.vx) > 8 ||
      S.parts.length ||
      S.waves.length ||
      S.flash ||
      S.nova ||
      S.glow ||
      S.surge ||
      S.tail ||
      S.arrivals.length ||
      S.shake ||
      S.boost ||
      Math.abs(S.lvf - this.v) > 0.004 ||
      this.rate.star !== CURVE.sr[this.v] ||
      this.rate.aur !== CURVE.ar[this.v],
    );
  }

  private needLoop(now: number): boolean {
    if (this.active()) return true;
    return !this.idleStopped && now < this.idleAt;
  }

  private kick() {
    const now = this.now();
    if (this.raf !== undefined || !this.needLoop(now)) return;
    this.last = now;
    this.raf = this.win.requestAnimationFrame(this.frame);
  }

  private frame = (now: number) => {
    this.raf = undefined;
    if (this.destroyed || !this.vis || this.doc.hidden || this.isReducedMotion()) return;
    const dt = clamp((now - this.last) / 1000, 0, 0.05);
    this.last = now;
    this.step(dt);
    this.applyRates();
    this.draw();
    if (this.needLoop(now)) {
      this.raf = this.win.requestAnimationFrame(this.frame);
    } else {
      // Stop both the canvas rAF loop and CSS drift after ~2s of inactivity.
      this.idleStopped = true;
      this.jump(this.v);
      this.syncCssMotion();
    }
  };

  private applyRates() {
    if (!this.anims) {
      this.anims = [];
      for (const el of this.chEl.querySelectorAll<HTMLElement>("[data-an]")) {
        if (typeof el.getAnimations !== "function") continue;
        const kind = el.dataset.an ?? "";
        for (const anim of el.getAnimations()) {
          this.anims.push([anim, kind]);
        }
      }
    }
    for (const q of ["star", "aur"] as const) {
      const r = this.rate[q];
      if (Math.abs(r - this.appliedRate[q]) > 0.003) {
        this.appliedRate[q] = r;
        for (const [anim, kind] of this.anims) {
          if (kind === q) anim.updatePlaybackRate(r);
        }
      }
    }
  }

  jump(level: number) {
    const v = clamp(level, 0, 4);
    this.v = v;
    this.k = v / 4;
    const S = this.S;
    S.tx = this.xs[v]!;
    S.x = this.xs[v]!;
    S.vx = 0;
    S.lvf = v;
    S.cur = ladder(this.k, true, 0);
    this.rate.star = CURVE.sr[v]!;
    this.rate.aur = CURVE.ar[v]!;
    this.clearFx();
    this.draw();
    this.applyRates();
  }

  private rgba(c: Rgb, a: number): string {
    return `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${Math.max(0, Math.min(1, a)).toFixed(3)})`;
  }

  draw() {
    const c = this.ctx;
    const S = this.S;
    if (!c || !S || !this.spr) return;
    c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    c.clearRect(0, 0, this.CW, this.CH);
    c.globalCompositeOperation = "source-over";
    c.globalAlpha = 1;
    const P = this.pal(S.lvf);
    this.drawBand(c, S, P);
    this.drawStops(c, S, P);
    this.drawFx(c, S, P);
    this.drawStar(c, S, P);
  }

  private breath(S: SimState): number {
    return 0.5 + 0.5 * Math.sin((S.t * 2 * Math.PI) / 1.7 - 1.2);
  }

  private flashEnv(S: SimState): number {
    const f = S.flash;
    if (!f) return 0;
    const t = S.t - f.t0;
    const at = 0.03;
    return f.amp * (t < at ? t / at : Math.exp(-(t - at) / f.dec));
  }

  private drawBand(c: CanvasRenderingContext2D, S: SimState, P: ResolvedPalette) {
    if (!this.spr || !this.bandClip) return;
    const { cy, bh } = this;
    const R = bh / 2;
    const cl = this.PX;
    const W = this.W;
    const f = S.lvf;
    const k = f / 4;
    const g = P.g;
    const cc = P.c;
    const add = P.add;
    const wa3 = clamp(f - 2, 0, 1);
    const wa4 = clamp(f - 3, 0, 1);
    const br = this.breath(S);
    const fl = this.flashEnv(S);
    const surge = 1 + 1.1 * S.surge;
    c.save();
    c.clip(this.bandClip);
    if (wa3 > 0.01) {
      c.globalCompositeOperation = add;
      c.globalAlpha = (0.09 + 0.15 * br) * wa3 + (0.13 + 0.17 * br) * wa4;
      c.drawImage(this.spr.core, S.x - W * 0.46, cy - bh * 1.15, W * 0.92, bh * 2.3);
      c.globalAlpha = 1;
      c.fillStyle = this.rgba(g, (0.04 + 0.055 * br) * wa4);
      c.fillRect(cl, cy - R, W, bh);
    }
    const xl = Math.max(cl + R, S.x);
    if (xl > cl + R + 0.5) {
      const hf = 0.42 + 0.5 * k;
      const la = (this.dark || P.dk > 0.5 ? 0.16 + 0.5 * k : 0.1 + 0.22 * k) * surge;
      c.globalCompositeOperation = add;
      const gr = c.createLinearGradient(cl, 0, xl, 0);
      gr.addColorStop(0, this.rgba(g, la * 0.12));
      gr.addColorStop(0.6, this.rgba(g, la * 0.72));
      gr.addColorStop(1, this.rgba(g, la));
      c.fillStyle = gr;
      c.beginPath();
      c.roundRect(cl, cy - R * hf, xl - cl, R * 2 * hf, R * hf);
      c.fill();
      const tw = 1.1 + 1.6 * k;
      const lineSoftness = 1 - 0.36 * wa3 - 0.16 * wa4;
      const g2 = c.createLinearGradient(cl, 0, xl, 0);
      g2.addColorStop(0, this.rgba(cc, 0));
      g2.addColorStop(0.3, this.rgba(cc, la * 1.2 * lineSoftness));
      g2.addColorStop(1, this.rgba(cc, Math.min(1, la * 2.2) * lineSoftness));
      c.fillStyle = g2;
      c.beginPath();
      c.roundRect(cl + R, cy - tw / 2, xl - cl - R, tw, tw / 2);
      c.fill();
      const np = Math.round(2 * wa3 + 2 * wa4);
      const span = xl - cl - R;
      for (let i = 0; i < np && span > 20; i += 1) {
        const ph = (S.t * (0.55 + 0.5 * wa4) + i / np) % 1;
        const px = cl + R + ph * span;
        const len = 18 + 10 * wa4;
        c.globalAlpha = Math.sin(Math.PI * ph) * (0.35 + 0.19 * wa4);
        c.drawImage(this.spr.comet, px - len, cy - 3 * (1 + wa4 * 0.4), len, 6 * (1 + wa4 * 0.4));
      }
      c.globalAlpha = 1;
    }
    const wp = this.warpP(f);
    if (wp.n > 0) {
      c.globalCompositeOperation = add;
      const boost = 1 + S.boost * 0.5;
      const Wd = W;
      const sp = this.spr.streak[f > 3.5 ? 1 : 0]!;
      const hh = bh / 2;
      for (let i = 0; i < wp.n && i < S.warp.length; i += 1) {
        const p = S.warp[i]!;
        const r = p.r;
        const y = cy + p.yo * (1 + r / (Wd * 0.8));
        if (Math.abs(y - cy) > hh) continue;
        const len = clamp((4 + r * 0.42 * wp.len + wp.spd * 0.018 * p.v * boost) * p.l, 3, r + 5);
        const a =
          wp.a * sstep(0, 14, r) * (1 - Math.pow(r / (Wd * 0.9), 2.2)) * (0.55 + 0.45 * p.v);
        if (a < 0.02) continue;
        const x = S.x + p.dir * r;
        const left = p.dir > 0 ? x - len : x;
        if (left >= cl + W || left + len <= cl) continue;
        const th = (1.2 + 0.9 * wa4) * p.w;
        const im = sp[p.tint]![p.dir > 0 ? 1 : 0]!;
        c.globalAlpha = Math.min(1, a);
        c.drawImage(im, left, y - th / 2, len, th);
      }
      c.globalAlpha = 1;
    }
    if (wa3 > 0.01) {
      c.globalCompositeOperation = add;
      c.globalAlpha = Math.min(1, (0.3 + 0.12 * br) * wa3 + (0.35 + 0.25 * br) * wa4);
      const rr = 24 + 14 * wa4 + 6 * br * wa4;
      c.drawImage(this.spr.core, S.x - rr, cy - rr * 0.72, rr * 2, rr * 1.44);
      c.globalAlpha = 1;
    }
    if (fl > 0.005) {
      c.globalCompositeOperation = P.add === "lighter" ? "lighter" : "source-over";
      c.fillStyle = this.rgba(cc, fl * (1 - 0.8 * wa3) * (this.dark || P.dk > 0.5 ? 1 : 0.8));
      c.fillRect(cl, cy - R, W, bh);
      c.globalAlpha = Math.min(1, fl * 0.9);
      const width = W * (1 - 0.24 * wa3);
      c.drawImage(this.spr.core, S.x - width * 0.5, cy - bh * 1.2, width, bh * 2.4);
      c.globalAlpha = 1;
    }
    c.restore();
    c.globalCompositeOperation = "source-over";
    if (fl > 0.02) {
      c.globalCompositeOperation = P.add;
      c.strokeStyle = this.rgba(cc, (0.7 * fl + 0.1) * (1 - 0.55 * wa3));
      c.lineWidth = 1.2;
      c.stroke(this.bandClip);
      c.globalCompositeOperation = "source-over";
    }
  }

  private drawStops(c: CanvasRenderingContext2D, S: SimState, P: ResolvedPalette) {
    const cy = this.cy;
    const R = this.bh / 2;
    const lightish = P.dk <= 0.5;
    const tick: Rgb = lightish ? [78, 76, 120] : [235, 228, 255];
    for (const x of this.xs) {
      const lit = x <= S.x + 1;
      if (Math.abs(x - S.x) < 4) continue;
      c.strokeStyle = this.rgba(lit ? P.c : tick, lit ? 0.55 : lightish ? 0.32 : 0.26);
      c.lineWidth = 1;
      c.lineCap = "round";
      const tl = Math.min(4, R * 0.32);
      c.beginPath();
      c.moveTo(x, cy - R + 2.5);
      c.lineTo(x, cy - R + 2.5 + tl);
      c.moveTo(x, cy + R - 2.5);
      c.lineTo(x, cy + R - 2.5 - tl);
      c.stroke();
      c.fillStyle = lit ? this.rgba(lightish ? P.g : P.c, 0.85) : this.rgba(tick, 0.4);
      c.beginPath();
      c.arc(x, cy, 1.2, 0, Math.PI * 2);
      c.fill();
    }
  }

  private drawFx(c: CanvasRenderingContext2D, S: SimState, P: ResolvedPalette) {
    if (!this.bandClip) return;
    const cy = this.cy;
    const cur = S.cur;
    const hh = this.bh / 2;
    const add = P.add;
    const g = P.g;
    const cc = P.c;
    const dk = this.dark || P.dk > 0.5;
    if (S.tail > 0.5) {
      const dir = S.tailDir;
      const L = S.tail;
      const e = cur.e * (cur.up ? 1 : 0.6);
      const hx = S.x;
      const soft = cur.up ? sstep(0.64, 1, e) : 0;
      const hw = Math.min(hh * 0.6, (1.0 + 2.6 * e) * (cur.up ? 1 - 0.24 * soft : 0.6));
      const a0 = (0.3 + 0.58 * e) * (cur.up ? 1 - 0.42 * soft : 0.5) * (dk ? 1 : 0.7);
      c.globalCompositeOperation = add;
      const gr = c.createLinearGradient(hx, 0, hx - dir * L, 0);
      gr.addColorStop(0, this.rgba(g, a0));
      gr.addColorStop(0.35, this.rgba(g, a0 * 0.42));
      gr.addColorStop(1, this.rgba(g, 0));
      c.fillStyle = gr;
      c.beginPath();
      c.moveTo(hx, cy - hw * 2.1);
      c.quadraticCurveTo(hx - dir * L * 0.5, cy - hw * 0.9, hx - dir * L, cy);
      c.quadraticCurveTo(hx - dir * L * 0.5, cy + hw * 0.9, hx, cy + hw * 2.1);
      c.closePath();
      c.fill();
      const g2 = c.createLinearGradient(hx, 0, hx - dir * L * 0.72, 0);
      g2.addColorStop(0, this.rgba(cc, a0 * (1.1 - 0.45 * soft)));
      g2.addColorStop(1, this.rgba(cc, 0));
      c.fillStyle = g2;
      c.beginPath();
      c.moveTo(hx, cy - hw * 0.75);
      c.lineTo(hx - dir * L * 0.72, cy);
      c.lineTo(hx, cy + hw * 0.75);
      c.closePath();
      c.fill();
    }
    c.save();
    c.clip(this.bandClip);
    c.globalCompositeOperation = add;
    for (const p of S.parts) {
      const q = 1 - p.age / p.life;
      c.fillStyle = this.rgba(dk ? cc : g, p.a * q * q * (dk ? 0.95 : 1));
      c.beginPath();
      c.arc(p.x, p.y, p.r * (0.6 + 0.5 * q), 0, Math.PI * 2);
      c.fill();
    }
    const far = Math.max(S.x - this.PX, this.PX + this.W - S.x);
    for (const r of S.waves) {
      const p = (S.t - r.t0) / r.life;
      if (p < 0 || p > 1) continue;
      const e = 1 - Math.pow(1 - p, 2.2);
      const rx = 9 + (far * r.span + 4) * e;
      const soft = sstep(0.5, 1, r.e);
      const al = (1 - p) * (1 - p) * r.a;
      c.strokeStyle = this.rgba(dk ? g : [255, 255, 255], al * 0.45);
      c.lineWidth = (r.w + 5) * (1 - p * 0.5);
      c.beginPath();
      c.ellipse(S.x, cy, rx, hh * 1.5, 0, 0, Math.PI * 2);
      c.stroke();
      c.strokeStyle = this.rgba(dk ? cc : [255, 255, 255], al * (1.3 - 0.65 * soft));
      c.lineWidth = r.w * (1 - p * 0.6);
      c.beginPath();
      c.ellipse(S.x, cy, rx, hh * 1.5, 0, 0, Math.PI * 2);
      c.stroke();
    }
    c.restore();
    if (S.nova) {
      c.save();
      c.clip(this.bandClip);
      const n = S.nova;
      const p = (S.t - n.t0) / n.life;
      const bell = Math.sin(Math.PI * Math.min(1, p));
      c.globalCompositeOperation = add;
      const len = (10 + 20 * n.k) * (0.5 + 0.5 * bell);
      const lv = Math.min(len * 0.6, hh + 3);
      c.strokeStyle = this.rgba(dk ? [255, 255, 255] : cc, 0.9 * bell);
      c.lineWidth = 1 + 0.6 * n.k;
      c.lineCap = "round";
      c.beginPath();
      c.moveTo(S.x - len, cy);
      c.lineTo(S.x + len, cy);
      c.moveTo(S.x, cy - lv);
      c.lineTo(S.x, cy + lv);
      c.stroke();
      c.restore();
    }
    c.globalCompositeOperation = "source-over";
  }

  private drawStar(c: CanvasRenderingContext2D, S: SimState, P: ResolvedPalette) {
    if (!STAR) return;
    const cy = this.cy;
    const cur = S.cur;
    const glow = S.glow;
    const f = S.lvf;
    const k = f / 4;
    const br = this.breath(S);
    const wa4 = clamp(f - 3, 0, 1);
    const dkStar = this.dark || P.dk > 0.5;
    const sz = this.bh * (0.82 + 0.38 * k) * (1 + 0.1 * glow * cur.e + 0.04 * br * wa4);
    c.globalCompositeOperation = P.add;
    const base = interp([0.18, 0.28, 0.42, 0.6, 0.85], f);
    const rad = interp([7, 9.5, 12.5, 16, 20], f) + (4 + 14 * cur.e) * glow;
    const hr = Math.min(this.H / 2 + 2, rad);
    const ha = base + 0.5 * glow * cur.e * (cur.up ? 1 : 0.4);
    const hg = c.createRadialGradient(S.x, cy, 0, S.x, cy, hr);
    hg.addColorStop(0, this.rgba(dkStar ? P.c : P.g, dkStar ? ha : ha * 0.55));
    hg.addColorStop(1, this.rgba(P.g, 0));
    c.fillStyle = hg;
    c.beginPath();
    c.arc(S.x, cy, hr, 0, Math.PI * 2);
    c.fill();
    c.globalCompositeOperation = "source-over";
    if (f > 3) {
      const dr = this.bh * 0.62;
      const dg = c.createRadialGradient(S.x, cy, dr * 0.25, S.x, cy, dr);
      dg.addColorStop(0, `rgba(60,16,150,${0.55 * wa4})`);
      dg.addColorStop(1, "rgba(60,16,150,0)");
      c.fillStyle = dg;
      c.beginPath();
      c.arc(S.x, cy, dr, 0, Math.PI * 2);
      c.fill();
    }
    c.save();
    c.translate(S.x, cy);
    const s = sz / 504;
    c.scale(s, s);
    c.translate(-512, -505);
    const gr = c.createLinearGradient(330, 265, 700, 745);
    if (dkStar) {
      gr.addColorStop(0, "#ffffff");
      gr.addColorStop(0.55, "#ece6ff");
      gr.addColorStop(1, f > 3 ? "#c9b6ff" : "#b3a6ff");
    } else {
      gr.addColorStop(0, "#d9d3ff");
      gr.addColorStop(0.55, "#a094ff");
      gr.addColorStop(1, "#6a5af0");
    }
    c.fillStyle = gr;
    c.fill(STAR);
    if (!dkStar) {
      c.lineWidth = 0.9 / s;
      c.strokeStyle = "rgba(70,55,200,.6)";
      c.stroke(STAR);
    } else if (f > 3) {
      c.lineWidth = 1.1 / s;
      c.strokeStyle = `rgba(104,56,226,${0.7 * wa4})`;
      c.stroke(STAR);
    }
    if (this.v === 4) {
      c.fillStyle = dkStar ? "#2f2fc8" : "#1d2a9c";
      for (const dx of [-44, 44]) {
        c.beginPath();
        c.roundRect(512 + dx - 17, 505 + 3 - 37 - 8, 34, 74, 17);
        c.fill();
      }
    }
    c.restore();
  }
}
