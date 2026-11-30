import { Blobatar } from "@blobatar/react";
import {
  KIN_FACE_DONE_MS,
  KIN_FACE_DOZE_AFTER_MS,
  kinFaceAfter,
  kinFaceBeat,
  type KinFaceBeat,
  type KinFaceState,
} from "@t3tools/client-runtime/kin/kinFaces";
import type { Expression } from "blobatar";
import { happy, idle, sad, sleepy, smug, thinking, unsure } from "blobatar/expression";
import { useEffect, useRef, useState } from "react";

import { observeVisibleAnimation } from "../lib/visibleAnimation";
import "./kinFace.css";

/** An agent's face on an open chat: what it is doing, and whether it may move. */
export interface KinFace {
  readonly state: KinFaceState;
  readonly live: boolean;
  /** When the chat last changed; a resting face dozes after a long quiet. */
  readonly quietSince?: string | null;
}

type Pose = KinFaceState | "dozing";

const lookingDown: Expression = { ...idle, p: { ...idle.p, edy: 14, esy: 0.85 } };
const shut: Expression = { ...idle, p: { ...idle.p, esy: 0.1 } };

// Reading looks down at the page, writing narrows in concentration, thinking looks up and away.
const POSE: Record<Pose, Expression> = {
  idle,
  dozing: sleepy,
  thinking,
  reading: lookingDown,
  writing: smug,
  waiting: unsure,
  failed: sad,
  done: happy,
};

/**
 * Still, it is one image of its pose, as cheap as any avatar. Live, it is that image on a wrapper
 * the compositor moves: a loop while it works, and at rest single beats with stillness between.
 */
export function KinAgentFace(props: {
  readonly seed: string;
  readonly size: number;
  readonly face: KinFace;
}) {
  const shown = useShownFace(props.face.state);
  if (!props.face.live)
    return <Blobatar name={props.seed} size={props.size} expression={POSE[shown]} alt="" />;
  return (
    <LiveFace
      seed={props.seed}
      size={props.size}
      shown={shown}
      quietSince={props.face.quietSince ?? null}
    />
  );
}

/** The state shown: the face's own, with a short happy moment when a turn ends well. */
function useShownFace(state: KinFaceState): KinFaceState {
  const [last, setLast] = useState(state);
  const [shown, setShown] = useState(state);
  if (last !== state) {
    setLast(state);
    setShown(kinFaceAfter(shown, state));
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends the done moment on a timer
  useEffect(() => {
    if (shown !== "done") return;
    const timer = setTimeout(
      () => setShown((now) => (now === "done" ? "idle" : now)),
      KIN_FACE_DONE_MS,
    );
    return () => clearTimeout(timer);
  }, [shown]);
  return shown;
}

function LiveFace(props: {
  readonly seed: string;
  readonly size: number;
  readonly shown: KinFaceState;
  readonly quietSince: string | null;
}) {
  const root = useRef<HTMLSpanElement>(null);
  const body = useRef<HTMLSpanElement>(null);
  const resting = props.shown === "idle";
  const dozing = useDozing(resting, props.quietSince);
  const pose: Pose = resting && dozing ? "dozing" : props.shown;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- joins the shared observer that pauses this face off screen, in a hidden tab and under reduced motion
  useEffect(() => observeVisibleAnimation(root.current), []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- schedules the resting face's single beats; nothing runs between them
  useEffect(() => {
    if (!resting) return;
    const since = props.quietSince === null ? Date.now() : Date.parse(props.quietSince);
    let index = 0;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      const { beat, waitMs } = kinFaceBeat(index++, Date.now() - since);
      timer = setTimeout(() => {
        if (root.current?.style.getPropertyValue("--visible-animation-state") === "running")
          playBeat(beat, body.current);
        schedule();
      }, waitMs);
    };
    schedule();
    return () => clearTimeout(timer);
  }, [resting, props.quietSince]);

  return (
    <span
      ref={root}
      data-kin-face={pose}
      className="relative inline-flex flex-none leading-none"
      style={{ width: props.size, height: props.size }}
    >
      <span ref={body} data-kin-face-body="" className="relative block size-full">
        <Blobatar name={props.seed} size={props.size} expression={POSE[pose]} alt="" />
        {pose === "idle" ? (
          <Blobatar
            name={props.seed}
            size={props.size}
            expression={shut}
            alt=""
            data-kin-face-lid=""
          />
        ) : null}
      </span>
    </span>
  );
}

/** True once a resting face has been quiet for `KIN_FACE_DOZE_AFTER_MS`; one timer, no polling. */
function useDozing(resting: boolean, quietSince: string | null): boolean {
  const [dozingFrom, setDozingFrom] = useState<string | null>(null);
  const key = `${resting}:${quietSince}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- one timer to the moment the quiet turns into dozing
  useEffect(() => {
    if (!resting) return;
    const since = quietSince === null ? Date.now() : Date.parse(quietSince);
    const left = since + KIN_FACE_DOZE_AFTER_MS - Date.now();
    const timer = setTimeout(() => setDozingFrom(key), Math.max(0, left));
    return () => clearTimeout(timer);
  }, [key, resting, quietSince]);
  return resting && dozingFrom === key;
}

const EASE = "cubic-bezier(0.45, 0, 0.55, 1)";

/** One beat, on transform or opacity only, so the compositor plays it and the page never repaints. */
function playBeat(beat: KinFaceBeat, body: HTMLElement | null) {
  if (beat === "blink") {
    body
      ?.querySelector("[data-kin-face-lid]")
      ?.animate(
        [{ opacity: 0 }, { opacity: 1, offset: 0.35 }, { opacity: 1, offset: 0.6 }, { opacity: 0 }],
        {
          duration: 170,
          easing: "ease-out",
        },
      );
    return;
  }
  if (beat === "tilt") {
    body?.animate(
      [
        { transform: "none" },
        { transform: "translateX(-0.5px) rotate(-8deg)", offset: 0.22 },
        { transform: "translateX(-0.5px) rotate(-8deg)", offset: 0.72 },
        { transform: "none" },
      ],
      { duration: 1500, easing: EASE },
    );
    return;
  }
  body?.animate(
    [{ transform: "none" }, { transform: "scale(1.045, 0.965)" }, { transform: "none" }],
    { duration: 2400, easing: EASE },
  );
}
