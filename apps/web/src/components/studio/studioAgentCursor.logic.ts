/**
 * The Studio agent cursor's motion and shape, ported from Tandem's native cursor
 * (native/desktop-control/CursorEngine.swift, SkydiveCursorMotion and buildDartPath): a 1 ms
 * fixed-step integrator whose coupled springs morph a dart into an orb at speed, an inertial
 * squash/stretch, a tapered liquid trail and click ripples. Time is in seconds, space in CSS px.
 */

export interface CursorPoint {
  readonly x: number;
  readonly y: number;
}

export interface CursorTrailNode extends CursorPoint {
  readonly radius: number;
}

export interface CursorRipple extends CursorPoint {
  readonly id: number;
  readonly born: number;
}

export interface CursorFrame extends CursorPoint {
  readonly morph: number;
  readonly tucked: number;
  readonly scale: number;
  readonly stretch: number;
  readonly stretchAxis: number;
  readonly trail: readonly CursorTrailNode[];
  readonly ripples: readonly CursorRipple[];
  /** False once everything has settled: the caller stops its animation frames. */
  readonly animating: boolean;
}

const RIPPLE_DURATION = 0.4;
const STEP = 0.001;
const MAX_CATCH_UP = 0.12;
const TRAIL_HISTORY = 0.18;

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const smooth = (x: number) => {
  const t = clamp01(x);
  return t * t * (3 - 2 * t);
};
const hypot = Math.hypot;

/** Skydive's critically damped spring easing. */
const springEase = (t: number) => {
  const u = clamp01(t);
  return u >= 1 ? 1 : (1 - (1 + 7 * u) * Math.exp(-7 * u)) / 0.99088;
};

/** How long a glide over `distance` px takes: quick, so it lands well before the next call. */
const glideDuration = (distance: number) => Math.max(0.16, Math.min(0.28, 0.13 + distance / 2400));

interface Glide {
  readonly start: CursorPoint;
  readonly target: CursorPoint;
  readonly startTime: number;
  readonly duration: number;
}

export class StudioCursorMotion {
  private simulatedTime: number | null = null;
  private glide: Glide | null = null;
  private target: CursorPoint;
  private x: number;
  private y: number;
  private vx = 0;
  private vy = 0;

  private tail = 0;
  private tailVelocity = 0;
  private shape = 0;
  private shapeVelocity = 0;
  private roundUntil = 0;
  private arrowRecovery = 1;

  private offsetX = 0;
  private offsetY = 0;
  private offsetVx = 0;
  private offsetVy = 0;
  private stretchAxis = 0;

  private pressed = false;
  private pressAmount = 0;
  private pressStart = 0;
  private pressFrom = 0;
  private lastTapTime = Number.NEGATIVE_INFINITY;
  private pendingClick = false;

  private ripples: CursorRipple[] = [];
  private nextRippleId = 1;
  private history: Array<{ time: number; x: number; y: number }> = [];

  constructor(at: CursorPoint, now: number) {
    this.x = at.x;
    this.y = at.y;
    this.target = at;
    this.simulatedTime = now;
    this.history = [{ time: now, x: at.x, y: at.y }];
  }

  get position(): CursorPoint {
    return { x: this.x, y: this.y };
  }

  /** Glides to `target`, starting from wherever the cursor is now. */
  moveTo(target: CursorPoint, now: number): void {
    this.advance(now);
    const distance = hypot(target.x - this.x, target.y - this.y);
    if (distance < 0.25) return;
    this.target = target;
    this.glide = {
      start: { x: this.x, y: this.y },
      target,
      startTime: now,
      duration: glideDuration(distance),
    };
  }

  /** Clicks where the cursor lands: now if it is still, else on arrival. */
  click(now: number): void {
    this.advance(now);
    if (this.glide === null) this.press(now);
    else this.pendingClick = true;
  }

  /** Advances the integrator to `now` and returns what to draw. */
  evaluate(now: number): CursorFrame {
    this.advance(now);
    this.ripples = this.ripples.filter((ripple) => now - ripple.born < RIPPLE_DURATION);

    if (this.pressed && now - this.pressStart >= 0.05) {
      this.pressed = false;
      this.pressFrom = this.pressAmount;
      this.pressStart = now;
    }
    const pressTarget = this.pressed ? 1 : 0;
    const pressProgress = smooth((now - this.pressStart) / (this.pressed ? 0.05 : 0.2));
    this.pressAmount = this.pressFrom + (pressTarget - this.pressFrom) * pressProgress;
    const scale = (1 - 0.125 * this.pressAmount) * 1.04;

    const morph = clamp01(this.shape * (1 - this.arrowRecovery * 0.85));
    const tucked = clamp01(this.tail * 0.85);
    const stretch = 0.13 * smooth(morph) * Math.tanh(hypot(this.offsetX, this.offsetY) / 14);
    const trail = this.buildTrail(now, morph);

    const moving = this.glide !== null || hypot(this.vx, this.vy) > 4;
    const springActive =
      Math.abs(this.shapeVelocity) > 0.0005 ||
      Math.abs(this.tailVelocity) > 0.0005 ||
      (this.shape > 0.005 && now >= this.roundUntil);
    const pressActive = Math.abs(this.pressAmount - pressTarget) > 0.002;
    const animating =
      moving || springActive || pressActive || this.pendingClick || this.ripples.length > 0;

    return {
      x: this.x,
      y: this.y,
      morph,
      tucked,
      scale,
      stretch,
      stretchAxis: this.stretchAxis,
      trail,
      ripples: this.ripples,
      animating,
    };
  }

  private press(now: number): void {
    // Rapid clicks within 150 ms keep the cursor rounded, as Tandem's TapBurst does.
    if (now - this.lastTapTime <= 0.15) {
      this.roundUntil = Math.max(this.roundUntil, now + 0.15);
      this.shape = Math.max(this.shape, 0.85);
    }
    this.lastTapTime = now;
    this.ripples.push({ id: this.nextRippleId++, x: this.x, y: this.y, born: now });
    this.pressed = true;
    this.pressFrom = this.pressAmount;
    this.pressStart = now;
  }

  private advance(now: number): void {
    const from = Math.max(this.simulatedTime ?? now, now - MAX_CATCH_UP);
    let t = from;
    while (t + STEP <= now) {
      t += STEP;
      this.step(t, STEP);
    }
    if (now > t) this.step(now, now - t);
    this.simulatedTime = Math.max(this.simulatedTime ?? now, now);
    if (this.pendingClick && this.glide === null) {
      this.pendingClick = false;
      this.press(now);
    }
  }

  private step(now: number, dt: number): void {
    const dtMs = dt * 1000;
    const prevX = this.x;
    const prevY = this.y;
    const glide = this.glide;
    if (glide === null) {
      this.vx = 0;
      this.vy = 0;
    } else {
      const u = glide.duration <= 0 ? 1 : clamp01((now - glide.startTime) / glide.duration);
      const p = springEase(u);
      this.x = glide.start.x + (glide.target.x - glide.start.x) * p;
      this.y = glide.start.y + (glide.target.y - glide.start.y) * p;
      this.vx = (this.x - prevX) / dt;
      this.vy = (this.y - prevY) / dt;
      if (u >= 1) {
        this.glide = null;
        this.x = glide.target.x;
        this.y = glide.target.y;
      }
    }

    const speed = hypot(this.vx, this.vy) / 1000;
    if (speed > 0.08) this.stretchAxis = Math.atan2(this.vy, this.vx);

    // Coupled asymmetric springs: quick to round off at speed, slow to settle back into a dart.
    const wantRound = speed > 0.65 || now < this.roundUntil;
    const targetTail = clamp01((speed - 0.35) / 1.4);
    const tailRising = targetTail > this.tail;
    const tailOmega = tailRising ? 0.24 : 0.0093;
    const tailDamp = tailRising ? 2 : 1.12;
    this.tailVelocity +=
      (tailOmega * tailOmega * (targetTail - this.tail) -
        tailDamp * tailOmega * this.tailVelocity) *
      dtMs;
    this.tail = clamp01(this.tail + this.tailVelocity * dtMs);
    if (this.tail >= 0.8 && speed < 0.35) this.roundUntil = Math.max(this.roundUntil, now + 0.15);

    const targetShape = wantRound ? Math.max(this.tail, now < this.roundUntil ? 1 : 0) : 0;
    const shapeRising = targetShape > this.shape;
    const shapeOmega = shapeRising ? 0.24 : 0.0093;
    const shapeDamp = shapeRising ? 2 : 1.12;
    this.shapeVelocity +=
      (shapeOmega * shapeOmega * (targetShape - this.shape) -
        shapeDamp * shapeOmega * this.shapeVelocity) *
      dtMs;
    this.shape = clamp01(this.shape + this.shapeVelocity * dtMs);

    // Snap back into a crisp dart within 38 px of the target.
    const distToTarget = hypot(this.target.x - this.x, this.target.y - this.y);
    const wantRecovery =
      distToTarget < 38 && now >= this.roundUntil ? 1 - smooth(distToTarget / 38) : 0;
    const deltaRecovery = Math.max(
      -0.014 * dtMs,
      Math.min(0.014 * dtMs, wantRecovery - this.arrowRecovery),
    );
    this.arrowRecovery = clamp01(this.arrowRecovery + deltaRecovery);

    const damp = 0.916 ** dtMs;
    this.offsetVx = (this.offsetVx + this.vx * 0.001 * -0.52 * dtMs) * damp;
    this.offsetVy = (this.offsetVy + this.vy * 0.001 * -0.52 * dtMs) * damp;
    this.offsetX = (this.offsetX + this.offsetVx * dtMs) * damp;
    this.offsetY = (this.offsetY + this.offsetVy * dtMs) * damp;

    const last = this.history.at(-1);
    if (last === undefined || hypot(this.x - last.x, this.y - last.y) > 1) {
      this.history.push({ time: now, x: this.x, y: this.y });
    }
    const keep = this.history.findIndex((sample) => sample.time >= now - TRAIL_HISTORY);
    if (keep > 0) this.history.splice(0, keep);
  }

  private buildTrail(now: number, morph: number): CursorTrailNode[] {
    if (morph <= 0.18 || hypot(this.vx, this.vy) <= 380) return [];
    const lookback = 0.0085 + 0.0042 * morph;
    const maxLength = 160;
    const out: CursorTrailNode[] = [];
    let total = 0;
    let prevX = this.x;
    let prevY = this.y;
    for (let index = this.history.length - 1; index >= 0; index--) {
      const sample = this.history[index]!;
      if (sample.time < now - lookback) break;
      const segment = hypot(sample.x - prevX, sample.y - prevY);
      if (segment < 1.5) continue;
      total += segment;
      if (total > maxLength) break;
      const age = clamp01((now - sample.time) / lookback);
      const radius = Math.max(0.9, 4.6 * morph * (1 - age) * (1 - total / (maxLength * 1.15)));
      out.push({ x: sample.x, y: sample.y, radius });
      prevX = sample.x;
      prevY = sample.y;
      if (out.length >= 10) break;
    }
    return out;
  }
}

const f = (n: number) => (Math.round(n * 100) / 100).toString();
const TAU = Math.PI * 2;

/** CoreGraphics `addArc(clockwise: false)`: the angle increases from `start` to `end`. */
function arcTo(
  out: string[],
  cx: number,
  cy: number,
  r: number,
  start: number,
  end: number,
  first: boolean,
): void {
  let sweep = (end - start) % TAU;
  if (sweep < 0) sweep += TAU;
  out.push(`${first ? "M" : "L"}${f(cx + r * Math.cos(start))} ${f(cy + r * Math.sin(start))}`);
  if (sweep < 1e-6) return;
  out.push(
    `A${f(r)} ${f(r)} 0 ${sweep > Math.PI ? 1 : 0} 1 ${f(cx + r * Math.cos(end))} ${f(cy + r * Math.sin(end))}`,
  );
}

const circle = (x: number, y: number, r: number) =>
  `M${f(x + r)} ${f(y)}A${f(r)} ${f(r)} 0 1 1 ${f(x - r)} ${f(y)}A${f(r)} ${f(r)} 0 1 1 ${f(x + r)} ${f(y)}Z`;

/** Tandem's three-arc notched dart (tip arc centered on 0,0), or a 5.29 px orb at morph 1. */
export function dartPath(morph: number, tucked: number): string {
  const m = smooth(morph);
  const t = clamp01(tucked);
  const r = 3.45 + 1.84 * m;
  if (m >= 0.995) return circle(0, 0, r);

  const wing = 1 - m;
  const right = { x: (9.65 * (1 - t) + 3.712 * t) * wing, y: (3.35 * (1 - t) + 3.9875 * t) * wing };
  const bottom = {
    x: (3.15 * (1 - t) + 3.712 * t) * wing,
    y: (10.4 * (1 - t) + 3.9875 * t) * wing,
  };
  const tipR = r * (0.45 + 0.55 * m);
  const lobeR = r * (0.42 + 0.58 * m);
  const angTR = Math.atan2(right.y, right.x);
  const angTB = Math.atan2(bottom.y, bottom.x);
  const angRB = Math.atan2(bottom.y - right.y, bottom.x - right.x);
  const tipStart = Math.atan2(Math.cos(angTB), -Math.sin(angTB));
  const tipEnd = Math.atan2(-Math.cos(angTR), Math.sin(angTR));

  const notchDepth = 0.49 * (1 - t) * (1 - m) * 6.2;
  const bisector = (angTR + angTB) / 2;
  const notchX = (right.x + bottom.x) / 2 - Math.cos(bisector) * notchDepth;
  const notchY = (right.y + bottom.y) / 2 - Math.sin(bisector) * notchDepth;

  const out: string[] = [];
  arcTo(out, 0, 0, tipR, tipStart, tipEnd, true);
  arcTo(out, right.x, right.y, lobeR, tipEnd, angRB + Math.PI * 0.42, false);
  const bottomStart = angRB - Math.PI * 0.42 + Math.PI;
  out.push(
    `Q${f(notchX)} ${f(notchY)} ${f(bottom.x + Math.cos(bottomStart) * lobeR)} ${f(bottom.y + Math.sin(bottomStart) * lobeR)}`,
  );
  arcTo(out, bottom.x, bottom.y, lobeR, bottomStart, tipStart, false);
  out.push("Z");
  return out.join("");
}

/**
 * The liquid trail behind the head: a circle per node joined by tapered quads. Every piece winds
 * the same way, so the nonzero fill is their union.
 */
export function trailPath(head: CursorPoint, trail: readonly CursorTrailNode[]): string {
  const out: string[] = [];
  let prevX = head.x;
  let prevY = head.y;
  let prevR = 5;
  for (const node of trail) {
    const dx = node.x - prevX;
    const dy = node.y - prevY;
    const dist = hypot(dx, dy);
    const r = Math.max(0.8, node.radius);
    out.push(circle(node.x, node.y, r));
    if (dist > 0.5) {
      const nx = -dy / dist;
      const ny = dx / dist;
      // Corners in clockwise (y-down) order, matching the circles' sweep.
      const quad: CursorPoint[] = [
        { x: prevX - nx * prevR, y: prevY - ny * prevR },
        { x: node.x - nx * r, y: node.y - ny * r },
        { x: node.x + nx * r, y: node.y + ny * r },
        { x: prevX + nx * prevR, y: prevY + ny * prevR },
      ];
      let area = 0;
      for (let i = 0; i < 4; i++) {
        const a = quad[i]!;
        const b = quad[(i + 1) % 4]!;
        area += a.x * b.y - b.x * a.y;
      }
      if (area < 0) quad.reverse();
      out.push(`M${quad.map((p) => `${f(p.x)} ${f(p.y)}`).join("L")}Z`);
    }
    prevX = node.x;
    prevY = node.y;
    prevR = r;
  }
  return out.join("");
}

/** The head's SVG transform: position, then squash/stretch along the motion axis, then scale. */
export function headTransform(frame: CursorFrame): string {
  const translate = `translate(${f(frame.x)} ${f(frame.y)})`;
  if (frame.stretch <= 0.002) return `${translate} scale(${f(frame.scale)})`;
  const degrees = f((frame.stretchAxis * 180) / Math.PI);
  const sx = f(frame.scale * (1 + frame.stretch));
  const sy = f(frame.scale * (1 - frame.stretch * 0.5));
  return `${translate} rotate(${degrees}) scale(${sx} ${sy}) rotate(-${degrees})`;
}

/** A ripple's ring at `now`: 3.1 to 14.4 px over 400 ms, fading exponentially. */
export function rippleRing(ripple: CursorRipple, now: number) {
  const p = clamp01((now - ripple.born) / RIPPLE_DURATION);
  const easeOut = 1 - (1 - p) * (1 - p);
  return {
    radius: 3.125 + (14.375 - 3.125) * easeOut,
    width: 1.25 - 0.45 * p,
    opacity: (0.8 * Math.expm1(2 * (1 - p))) / Math.expm1(2),
  };
}

/** A screenshot shrunk to a small RGBA grid, for comparing two frames cheaply. */
export interface StudioFrameGrid {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
}

/** A changed area, in fractions of the frame (0 to 1 on each axis). */
export interface StudioFrameRegion {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/** A channel must move this much (of 255) for a cell to count as changed. */
const CHANGE_THRESHOLD = 32;
/** Fewer changed cells than this is noise: a caret blink, antialiasing, a hover state. */
const MIN_CHANGED_CELLS = 4;
/** A change covering more of the frame than this reads as a new screen: click its centre. */
const WHOLE_FRAME = 0.6;

/** Where two frames of the same size differ, or null when nothing visibly changed. */
export function changedRegion(
  before: StudioFrameGrid,
  after: StudioFrameGrid,
): StudioFrameRegion | null {
  if (before.width !== after.width || before.height !== after.height) return null;
  let left = after.width;
  let top = after.height;
  let right = -1;
  let bottom = -1;
  let changed = 0;
  for (let y = 0; y < after.height; y++) {
    for (let x = 0; x < after.width; x++) {
      const i = (y * after.width + x) * 4;
      const delta = Math.max(
        Math.abs(before.data[i]! - after.data[i]!),
        Math.abs(before.data[i + 1]! - after.data[i + 1]!),
        Math.abs(before.data[i + 2]! - after.data[i + 2]!),
      );
      if (delta < CHANGE_THRESHOLD) continue;
      changed += 1;
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x);
      bottom = Math.max(bottom, y);
    }
  }
  if (changed < MIN_CHANGED_CELLS) return null;
  return {
    left: left / after.width,
    top: top / after.height,
    right: (right + 1) / after.width,
    bottom: (bottom + 1) / after.height,
  };
}

/** Where the cursor clicks for a change, in CSS px of a `width` by `height` frame. */
export function changeClickPoint(
  region: StudioFrameRegion,
  width: number,
  height: number,
): CursorPoint {
  const whole = (region.right - region.left) * (region.bottom - region.top) > WHOLE_FRAME;
  const x = whole ? 0.5 : (region.left + region.right) / 2;
  const y = whole ? 0.5 : (region.top + region.bottom) / 2;
  return { x: x * width, y: y * height };
}
