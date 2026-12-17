import { useEffect, useRef, useState } from "react";

import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useClientSettings } from "~/hooks/useSettings";
import { useStableCallback } from "~/hooks/useStableCallback";
import type { MascotMood } from "./sessionMascot.logic";

type Frame = { rows: readonly string[]; dy?: number; dx?: number };
type Mode = "idle" | "blink" | "hop" | "pet" | "work" | "cheer" | "shake" | "sit";

const PALETTE: Record<string, string> = {
  o: "#7d766a",
  w: "#f6f2e6",
  s: "#d9d1bc",
  e: "#1b1a17",
  p: "#f0a0a0",
};
const HEAD = ["....ooo....", "...owwwo...", "..owwwwwo..", "..owwwwwo.."];
const EYES = ".owewwwewo.";
const CLOSED = ".owowwwowo.";
const CHEEKS = ".owpwwwpwo.";
const BODY = [".owwwwwwso.", ".owwwwwwso.", "..owwwwso..", "..owwwsso..", "...oooo...."];
const SQUASH = [".owwwwwwso.", "..owwwwso..", "..oooooo..."];
const frame = (eyes: string, dy = 0, body = BODY): Frame => ({
  rows: [...HEAD, eyes, CHEEKS, ...body],
  dy,
});

const IDLE = frame(EYES);
const BLINK = frame(CLOSED);
const HOP = [frame(EYES, 0, SQUASH), frame(EYES, 3), frame(EYES, 5), frame(EYES, 3)];
const PET = [frame(EYES, 0, SQUASH), frame(EYES, 4), frame(EYES, 6), frame(EYES, 4), BLINK];
const SHAKE = [-1, 1, -1].map((dx): Frame => ({ ...BLINK, dx }));

const PX = 3;
const WIDTH = 11 * PX;
const SPEED_PX_PER_S = 60;
const FRAME_MS = 130;
// 9 frames at 130 ms: one hop, then a rest, about every 1.2 s.
const WORK_CYCLE = 9;
const ONE_SHOT_FRAMES: Partial<Record<Mode, number>> = {
  pet: PET.length,
  cheer: HOP.length,
  shake: SHAKE.length,
};

const restingMode = (mood: MascotMood): Mode =>
  mood === "working" ? "work" : mood === "idle" ? "idle" : "sit";
const moodMode = (mood: MascotMood): Mode =>
  mood === "done" ? "cheer" : mood === "error" ? "shake" : restingMode(mood);

function Sprite({ frame, flip }: { frame: Frame; flip: boolean }) {
  // One path per colour keeps the sprite to a handful of DOM nodes.
  const paths = Object.entries(PALETTE).map(([cell, fill]) => {
    const d = frame.rows
      .flatMap((row, y) => [...row].flatMap((c, x) => (c === cell ? [`M${x} ${y}h1v1h-1z`] : [])))
      .join("");
    return d ? <path key={cell} d={d} fill={fill} /> : null;
  });
  return (
    <svg
      width={WIDTH}
      height={frame.rows.length * PX}
      viewBox={`0 0 11 ${frame.rows.length}`}
      shapeRendering="crispEdges"
      className="block"
      style={{
        transform: `translate(${(frame.dx ?? 0) * PX}px, ${-(frame.dy ?? 0) * PX}px) scaleX(${flip ? -1 : 1})`,
      }}
    >
      {paths}
    </svg>
  );
}

/** Ricey, the rice grain that hops along the top of every session's composer. */
export function SessionMascot({ mood }: { mood: MascotMood }) {
  const enabled = useClientSettings((settings) => settings.riceyEnabled);
  return enabled ? <Ricey mood={mood} /> : null;
}

function Ricey({ mood }: { mood: MascotMood }) {
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const rootRef = useRef<HTMLDivElement>(null);
  const previousMood = useRef(mood);
  const rest = restingMode(mood);
  const [mode, setMode] = useState<Mode>(rest);
  const [x, setX] = useState(24);
  const [travelMs, setTravelMs] = useState(0);
  const [flip, setFlip] = useState(false);
  const [step, setStep] = useState(0);
  const go = useStableCallback((next: typeof mode) => {
    setStep(0);
    setMode(next);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the reaction when the thread's status changes
  useEffect(() => {
    if (previousMood.current === mood) return;
    previousMood.current = mood;
    go(moodMode(mood));
  }, [go, mood]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- idle timer that schedules the next wander
  useEffect(() => {
    if (reducedMotion || mode !== "idle") return;
    const timer = setTimeout(
      () => {
        const lane = rootRef.current?.parentElement?.clientWidth ?? 0;
        const target = Math.round(8 + Math.random() * Math.max(0, lane - WIDTH - 16));
        if (Math.random() < 0.35 || Math.abs(target - x) < 24) return go("blink");
        setFlip(target < x);
        setTravelMs((Math.abs(target - x) / SPEED_PX_PER_S) * 1000);
        setX(target);
        go("hop");
      },
      1600 + Math.random() * 2600,
    );
    return () => clearTimeout(timer);
  }, [go, mode, reducedMotion, x]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- frame clock; runs only while Ricey moves
  useEffect(() => {
    if (reducedMotion || mode === "idle" || mode === "sit") return;
    if (mode === "blink") {
      const timer = setTimeout(() => go(rest), 160);
      return () => clearTimeout(timer);
    }
    const id = setInterval(() => setStep((s) => s + 1), FRAME_MS);
    const frames = ONE_SHOT_FRAMES[mode];
    const done = frames ? setTimeout(() => go(rest), frames * FRAME_MS) : null;
    return () => {
      clearInterval(id);
      if (done) clearTimeout(done);
    };
  }, [go, mode, reducedMotion, rest]);

  const current = reducedMotion
    ? mood === "error"
      ? BLINK
      : IDLE
    : mode === "blink"
      ? BLINK
      : mode === "pet"
        ? PET[Math.min(step, PET.length - 1)]!
        : mode === "hop"
          ? HOP[step % HOP.length]!
          : mode === "cheer"
            ? HOP[Math.min(step, HOP.length - 1)]!
            : mode === "shake"
              ? SHAKE[Math.min(step, SHAKE.length - 1)]!
              : mode === "work"
                ? (HOP[step % WORK_CYCLE] ?? IDLE)
                : IDLE;

  return (
    <div
      ref={rootRef}
      aria-hidden
      onClick={() => (mode === "idle" || mode === "sit") && go("pet")}
      onTransitionEnd={() => mode === "hop" && go(rest)}
      className="pointer-events-auto absolute bottom-full left-0 cursor-pointer select-none"
      style={{
        transform: `translateX(${x}px)`,
        transition: reducedMotion ? undefined : `transform ${travelMs}ms linear`,
      }}
    >
      <Sprite frame={current} flip={flip} />
    </div>
  );
}
