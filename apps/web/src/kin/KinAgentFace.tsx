import { Blobatar } from "@blobatar/react";
import { createKinFaceBeats } from "@t3tools/client-runtime/kin/kinFaceBeats";
import type { KinFaceBeat, KinFaceState, KinFaceTurn } from "@t3tools/client-runtime/kin/kinFaces";
import type { KinMessage } from "@t3tools/contracts";
import { useKinFaceDozing, useKinShownFace } from "@t3tools/client-runtime/kin/react/kinFaceHooks";
import type { Expression } from "blobatar";
import { happy, idle, sad, sleepy, smug, thinking, unsure } from "blobatar/expression";
import { type CSSProperties, type RefObject, useEffect, useRef, useState } from "react";

import "./kinFace.css";

/** An agent's face on an open chat: what it is doing, and whether it may move. */
export interface KinFace {
  readonly state: KinFaceState;
  readonly live: boolean;
  /** When the chat last changed; a resting face dozes after a long quiet. */
  readonly quietSince?: string | null;
  /** The turn the face watches and the chat's messages: the happy moment waits for its reply. */
  readonly landing?: {
    readonly turn: KinFaceTurn | null;
    readonly messages: ReadonlyArray<KinMessage>;
  };
}

type Pose = KinFaceState | "dozing";

const NO_MESSAGES: ReadonlyArray<KinMessage> = [];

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
  const shown = useKinShownFace(
    props.face.state,
    props.face.landing?.turn ?? null,
    props.face.landing?.messages ?? NO_MESSAGES,
  );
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

function LiveFace(props: {
  readonly seed: string;
  readonly size: number;
  readonly shown: KinFaceState;
  readonly quietSince: string | null;
}) {
  const root = useRef<HTMLSpanElement>(null);
  const body = useRef<HTMLSpanElement>(null);
  const resting = props.shown === "idle";
  const running = useFaceRunning(root);
  const dozing = useKinFaceDozing(resting, props.quietSince, running);
  const pose: Pose = resting && dozing ? "dozing" : props.shown;

  const [shownAt] = useState(() => Date.now());
  const quietSince = props.quietSince === null ? shownAt : Date.parse(props.quietSince);
  const beats = useRef<ReturnType<typeof createKinFaceBeats> | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the face's beat timer for as long as it is mounted
  useEffect(() => {
    const own = createKinFaceBeats("web", (beat) => playBeat(beat, body.current) ?? null);
    beats.current = own;
    return () => {
      own.dispose();
      beats.current = null;
    };
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- arms the resting face's beat timer only while it can move, and cancels a beat in flight when it can't
  useEffect(() => {
    beats.current?.update({ moving: running && resting, quietSince });
  }, [running, resting, quietSince]);

  return (
    <span
      ref={root}
      data-kin-face={pose}
      className="relative inline-flex flex-none leading-none"
      style={
        {
          width: props.size,
          height: props.size,
          "--visible-animation-state": running ? "running" : "paused",
          "--visible-animation-will-change": running ? "transform" : "auto",
        } as CSSProperties
      }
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

/**
 * Whether this face may move: on screen, in a visible tab, and without reduced motion. Its beats
 * follow this at once, so a change lands on the still pose instead of finishing the beat.
 */
function useFaceRunning(root: RefObject<HTMLElement | null>): boolean {
  const [running, setRunning] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the browser's intersection, tab visibility and reduced-motion signals
  useEffect(() => {
    const element = root.current;
    if (element === null || typeof IntersectionObserver === "undefined") return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    let intersecting = false;
    const update = () =>
      setRunning(intersecting && document.visibilityState === "visible" && !reduced.matches);
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) intersecting = entry.isIntersecting;
      update();
    });
    observer.observe(element);
    reduced.addEventListener("change", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      observer.disconnect();
      reduced.removeEventListener("change", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, [root]);
  return running;
}

const EASE = "cubic-bezier(0.45, 0, 0.55, 1)";

/** One beat, on transform or opacity only, so the compositor plays it and the page never repaints. */
function playBeat(beat: KinFaceBeat, body: HTMLElement | null): Animation | undefined {
  if (beat === "blink") {
    return body
      ?.querySelector("[data-kin-face-lid]")
      ?.animate(
        [{ opacity: 0 }, { opacity: 1, offset: 0.35 }, { opacity: 1, offset: 0.6 }, { opacity: 0 }],
        {
          duration: 170,
          easing: "ease-out",
        },
      );
  }
  if (beat === "tilt") {
    return body?.animate(
      [
        { transform: "none" },
        { transform: "translateX(-0.5px) rotate(-8deg)", offset: 0.22 },
        { transform: "translateX(-0.5px) rotate(-8deg)", offset: 0.72 },
        { transform: "none" },
      ],
      { duration: 1500, easing: EASE },
    );
  }
  return body?.animate(
    [{ transform: "none" }, { transform: "scale(1.045, 0.965)" }, { transform: "none" }],
    { duration: 2400, easing: EASE },
  );
}
