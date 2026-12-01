import { Blobatar } from "@blobatar/react";
import { createKinFaceMotion } from "@t3tools/client-runtime/kin/kinFaceBeats";
import {
  KIN_FACE_GESTURES,
  KIN_FACE_REST,
  kinFaceFrame,
  kinFaceLayers,
  kinFaceSeed,
  type KinFaceEase,
  type KinFaceFrame,
  type KinFaceGestureName,
  type KinFaceKey,
  type KinFacePose,
  type KinFaceTransform,
} from "@t3tools/client-runtime/kin/kinFaceMotion";
import type { KinFaceState, KinFaceTurn } from "@t3tools/client-runtime/kin/kinFaces";
import type { KinMessage } from "@t3tools/contracts";
import { useKinFaceDozing, useKinShownFace } from "@t3tools/client-runtime/kin/react/kinFaceHooks";
import { blobatar, type Expression } from "blobatar";
import { happy, idle, sad, sleepy, smug, surprised, thinking, unsure } from "blobatar/expression";
import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";

import "./kinFace.css";

/** An agent's face on an open chat: what it is doing, and whether it may move. */
export interface KinFace {
  readonly state: KinFaceState;
  readonly live: boolean;
  /** When the chat last changed; a resting face dozes after a long quiet. */
  readonly quietSince?: string | null;
  /** The turn the face watches and the chat's messages: it celebrates when its reply lands. */
  readonly landing?: {
    readonly turn: KinFaceTurn | null;
    readonly messages: ReadonlyArray<KinMessage>;
  };
}

const NO_MESSAGES: ReadonlyArray<KinMessage> = [];

const lookingDown: Expression = { ...idle, p: { ...idle.p, edy: 8, esy: 0.85 } };
const determined: Expression = { ...idle, p: { ...idle.p, esx: 1.2, esy: 0.7, tilt: -6 } };

// Reading looks down at the page, writing narrows in concentration, thinking looks up and away,
// a tool gets a determined squint, and a new message from the person widens the eyes.
const POSE: Record<KinFacePose, Expression> = {
  idle,
  dozing: sleepy,
  thinking,
  reading: lookingDown,
  writing: smug,
  tool: determined,
  waiting: unsure,
  failed: sad,
  done: happy,
  noticed: surprised,
};

/**
 * Still, it is one image of its pose, as cheap as any avatar. Live, it is a small creature: its
 * body and its eyes drawn as two images on layers the compositor moves, with one gesture at a time
 * (a glance, a blink, a shift of weight, a hop) and a rest between them. Nothing repaints.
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
  return (
    <KinFitted seed={props.seed} size={props.size}>
      {(frame) =>
        props.face.live ? (
          <LiveFace
            seed={props.seed}
            frame={frame}
            shown={shown}
            quietSince={props.face.quietSince ?? null}
          />
        ) : (
          <Blobatar name={props.seed} size={frame.drawn} expression={POSE[shown]} alt="" />
        )
      }
    </KinFitted>
  );
}

/** A still blobatar whose body, not its square, fills `size`: a header's group or agent. */
export function KinFittedBlobatar(props: { readonly seed: string; readonly size: number }) {
  return (
    <KinFitted seed={props.seed} size={props.size}>
      {(frame) => <Blobatar name={props.seed} size={frame.drawn} alt="" draggable={false} />}
    </KinFitted>
  );
}

function KinFitted(props: {
  readonly seed: string;
  readonly size: number;
  readonly children: (frame: KinFaceFrame) => ReactNode;
}) {
  const frame = kinFaceFrame(blobatar(props.seed, { size: 100 }), props.size);
  return (
    <span
      className="relative inline-flex flex-none"
      style={{ width: props.size, height: props.size }}
    >
      <span
        className="absolute"
        style={{ left: frame.left, top: frame.top, width: frame.drawn, height: frame.drawn }}
      >
        {props.children(frame)}
      </span>
    </span>
  );
}

const svgUrl = (svg: string) => `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;

function LiveFace(props: {
  readonly seed: string;
  readonly frame: KinFaceFrame;
  readonly shown: KinFaceState;
  readonly quietSince: string | null;
}) {
  const root = useRef<HTMLSpanElement>(null);
  const body = useRef<HTMLSpanElement>(null);
  const eyes = useRef<HTMLSpanElement>(null);
  const resting = props.shown === "idle";
  const running = useFaceRunning(root);
  const dozing = useKinFaceDozing(resting, props.quietSince, running);
  const pose: KinFacePose = resting && dozing ? "dozing" : props.shown;
  const layers = kinFaceLayers(blobatar(props.seed, { size: 96, expression: POSE[pose] }));
  const art = {
    body: svgUrl(layers.body),
    eyes: layers.eyes === null ? null : svgUrl(layers.eyes),
  };

  const step = props.frame.unit / props.frame.drawn;
  const motion = useRef<ReturnType<typeof createKinFaceMotion> | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the face's gesture timer for as long as it is mounted
  useEffect(() => {
    const own = createKinFaceMotion(kinFaceSeed(props.seed), (gesture) =>
      playGesture(gesture, body.current, eyes.current, step),
    );
    motion.current = own;
    return () => {
      own.dispose();
      motion.current = null;
    };
  }, [props.seed, step]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- gestures only while the face can move; a gesture in flight stops when it can't
  useEffect(() => {
    motion.current?.update({ moving: running, pose });
  }, [running, pose]);

  const rest = KIN_FACE_REST[pose];
  return (
    <span
      ref={root}
      data-kin-face={pose}
      className="relative inline-flex flex-none leading-none"
      style={
        {
          width: props.frame.drawn,
          height: props.frame.drawn,
          "--visible-animation-will-change": running ? "transform" : "auto",
        } as CSSProperties
      }
    >
      <span data-kin-face-rest="" style={{ transform: transformOf(rest.body, step) }}>
        <span ref={body} data-kin-face-body="">
          <img src={art.body} alt="" draggable={false} />
          {art.eyes === null ? null : (
            <span data-kin-face-eyes-rest="" style={{ transform: transformOf(rest.eyes, step) }}>
              <span ref={eyes} data-kin-face-eyes="">
                <img src={art.eyes} alt="" draggable={false} />
              </span>
            </span>
          )}
        </span>
      </span>
    </span>
  );
}

/**
 * Whether this face may move: on screen, in a visible tab, and without reduced motion. Its
 * gestures follow this at once, so a change lands on the still pose instead of finishing one.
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

const EASE: Record<KinFaceEase, string> = {
  linear: "linear",
  in: "cubic-bezier(0.5, 0, 0.75, 0)",
  out: "cubic-bezier(0.25, 1, 0.5, 1)",
  inOut: "cubic-bezier(0.45, 0, 0.55, 1)",
  back: "cubic-bezier(0.34, 1.56, 0.64, 1)",
};

/** `step` turns the transform's stage fractions into fractions of the drawing it moves. */
const transformOf = (t: KinFaceTransform | undefined, step: number) =>
  `translate(${(t?.x ?? 0) * step * 100}%, ${(t?.y ?? 0) * step * 100}%) rotate(${t?.r ?? 0}deg) scale(${t?.sx ?? 1}, ${t?.sy ?? 1})`;

/** A gesture's keys as one layer's keyframes; each segment eases as the key it arrives at asks. */
const framesOf = (
  keys: ReadonlyArray<KinFaceKey>,
  layer: "body" | "eyes",
  step: number,
): Keyframe[] =>
  keys.map((key, index) => ({
    offset: key.t,
    transform: transformOf(key[layer], step),
    easing: EASE[keys[index + 1]?.ease ?? "inOut"],
  }));

/** One gesture on the body and the eyes, transform only, so the compositor plays every frame. */
function playGesture(
  name: KinFaceGestureName,
  body: HTMLElement | null,
  eyes: HTMLElement | null,
  step: number,
) {
  const { ms, keys } = KIN_FACE_GESTURES[name];
  const moves = [
    body?.animate(framesOf(keys, "body", step), { duration: ms }),
    keys.some((key) => key.eyes !== undefined)
      ? eyes?.animate(framesOf(keys, "eyes", step), { duration: ms })
      : undefined,
  ];
  return {
    cancel: () => {
      for (const move of moves) move?.cancel();
    },
  };
}
