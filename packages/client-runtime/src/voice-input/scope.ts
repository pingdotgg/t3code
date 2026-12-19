type VoiceScopeLevel = {
  readonly roomDb: number;
  readonly peakDb: number;
  readonly energy: number;
};

export const INITIAL_VOICE_SCOPE_LEVEL: VoiceScopeLevel = { roomDb: -55, peakDb: -30, energy: 0 };

function bounded(value: number, min: number, max: number) {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min;
}

/** Auto-level the display without altering the audio. Silence still advances both followers. */
export function advanceVoiceScope(
  previous: VoiceScopeLevel,
  decibels: number | undefined,
  elapsedMs: number,
): VoiceScopeLevel {
  const db = bounded(decibels ?? -120, -120, 0);
  const dt = Math.max(0, Number.isFinite(elapsedMs) ? elapsedMs : 0);
  const follow = (value: number, target: number, timeMs: number) =>
    value + (target - value) * (1 - Math.exp(-dt / timeMs));
  const room = bounded(previous.roomDb, -120, 0);
  const roomDb = follow(room, db, db < room ? 300 : 6000);
  const floor = Math.max(-60, roomDb);
  const lowest = floor + 16;
  const peak = bounded(previous.peakDb, -120, 16);
  const peakDb = Math.max(lowest, db > peak ? follow(peak, db, 40) : follow(peak, lowest, 3000));
  const low = Math.max(floor + 5, peakDb - 24);
  const energy = bounded((1.18 * (db - low)) / Math.max(peakDb - low, 1), 0, 1);
  return { roomDb, peakDb, energy };
}

export type VoiceRibbonPoint = {
  readonly x: number;
  readonly y: number;
};

type VoiceRibbonGeometry = {
  readonly primary: readonly VoiceRibbonPoint[];
  readonly secondary: readonly VoiceRibbonPoint[];
  readonly primaryOpacity: number;
  readonly secondaryOpacity: number;
};

/** Two overlapping harmonic silk ribbons radiating center-out from live voice energy. */
export function projectVoiceRibbon(
  history: ArrayLike<number>,
  width: number,
  height: number,
  phase: number,
  options: {
    readonly reducedMotion: boolean;
    readonly processing?: boolean;
    readonly preparing?: boolean;
    readonly compact?: boolean;
  },
): VoiceRibbonGeometry {
  const w = Math.max(0, Number.isFinite(width) ? width : 0);
  const h = Math.max(2, Number.isFinite(height) ? height : 2);
  if (w < 4) {
    return { primary: [], secondary: [], primaryOpacity: 0, secondaryOpacity: 0 };
  }

  const { reducedMotion, processing = false, preparing = false, compact = false } = options;
  const padX = compact ? 1.5 : 2.5;
  const usableW = Math.max(1, w - padX * 2);
  const midY = h / 2;
  const maxAmp = Math.max(2, h * 0.46);
  const pointCount = compact ? 15 : 29;
  const spreadSamples = compact ? 4 : 6;
  const len = history.length;

  const sampleAt = (floatIndex: number) => {
    if (len === 0) return 0;
    const clamped = bounded(floatIndex, 0, len - 1);
    const i0 = Math.floor(clamped);
    const i1 = Math.min(len - 1, i0 + 1);
    const frac = clamped - i0;
    return bounded(history[i0] ?? 0, 0, 1) * (1 - frac) + bounded(history[i1] ?? 0, 0, 1) * frac;
  };

  const live = len > 0 ? bounded(history[len - 1] ?? 0, 0, 1) : 0;
  const recentPeak = Math.max(live, sampleAt(len - 2), sampleAt(len - 3));
  const activePhase = reducedMotion ? 0 : phase;
  const primary: VoiceRibbonPoint[] = [];
  const secondary: VoiceRibbonPoint[] = [];

  for (let k = 0; k < pointCount; k++) {
    const u = k / (pointCount - 1);
    const x = padX + u * usableW;
    const distFromCenter = Math.abs(2 * u - 1);
    const env = Math.pow(Math.sin(u * Math.PI), 1.25);

    const primaryLocal = sampleAt(len - 1 - distFromCenter * spreadSamples);
    const secondaryLocal = sampleAt(len - 1 - (1.4 + distFromCenter * spreadSamples));

    const pEnergy = Math.pow(primaryLocal * 0.65 + live * 0.35, 1.05);
    const sEnergy = Math.pow(secondaryLocal * 0.7 + recentPeak * 0.3, 1.05);

    const primaryScale = preparing
      ? reducedMotion
        ? 0.16
        : 0.24
      : processing
        ? 0.32
        : reducedMotion
          ? 0.45 * live
          : pEnergy < 0.03
            ? 0
            : pEnergy;

    const secondaryScale = preparing
      ? reducedMotion
        ? 0
        : 0.2
      : processing
        ? 0.28
        : reducedMotion
          ? 0.35 * live
          : sEnergy < 0.03
            ? 0
            : sEnergy;

    const yPrimary = midY + Math.sin(u * 2.6 * Math.PI + activePhase) * maxAmp * primaryScale * env;
    const ySecondary =
      midY +
      Math.sin(u * 3.8 * Math.PI - activePhase * 1.25 + 1.4) * maxAmp * 0.95 * secondaryScale * env;

    primary.push({ x, y: yPrimary });
    secondary.push({ x, y: ySecondary });
  }

  const visibleEnergy = preparing ? 0.3 : processing ? 0.62 : recentPeak;
  return {
    primary,
    secondary,
    primaryOpacity: preparing ? 0.52 : 0.28 + 0.68 * visibleEnergy,
    secondaryOpacity: preparing
      ? reducedMotion
        ? 0
        : 0.36
      : visibleEnergy < 0.03
        ? 0
        : 0.22 + 0.56 * visibleEnergy,
  };
}

/** Smooth C1 quadratic midpoint spline SVG path string for a ribbon point series. */
export function voiceRibbonSvgPath(points: readonly VoiceRibbonPoint[]): string {
  const first = points[0];
  if (!first) return "";
  if (points.length === 1) return `M ${first.x.toFixed(2)} ${first.y.toFixed(2)}`;
  const parts: string[] = [`M ${first.x.toFixed(2)} ${first.y.toFixed(2)}`];
  for (let i = 1; i < points.length - 1; i++) {
    const cur = points[i]!;
    const next = points[i + 1]!;
    const mx = (cur.x + next.x) / 2;
    const my = (cur.y + next.y) / 2;
    parts.push(`Q ${cur.x.toFixed(2)} ${cur.y.toFixed(2)} ${mx.toFixed(2)} ${my.toFixed(2)}`);
  }
  const last = points[points.length - 1]!;
  parts.push(`L ${last.x.toFixed(2)} ${last.y.toFixed(2)}`);
  return parts.join(" ");
}

export function formatVoiceElapsed(seconds: number): string {
  const total = Math.floor(bounded(seconds, 0, Number.MAX_SAFE_INTEGER));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}
