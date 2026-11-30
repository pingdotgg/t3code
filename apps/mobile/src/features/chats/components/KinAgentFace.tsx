import { Blobatar } from "@blobatar/react-native";
import { createKinFaceBeats } from "@t3tools/client-runtime/kin/kinFaceBeats";
import type { KinFaceBeat, KinFaceState, KinFaceTurn } from "@t3tools/client-runtime/kin/kinFaces";
import type { KinMessage } from "@t3tools/contracts";
import { useKinFaceDozing, useKinShownFace } from "@t3tools/client-runtime/kin/react/kinFaceHooks";
import type { Expression } from "blobatar";
import { happy, idle, sad, sleepy, smug, thinking, unsure } from "blobatar/expression";
import { useEffect, useState } from "react";
import Animated, {
  cancelAnimation,
  Easing,
  interpolate,
  type SharedValue,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withTiming,
} from "react-native-reanimated";

import { useAppActive, useReduceMotionEnabled } from "../../../lib/appState";

/** An agent's face on an open chat: what it is doing, and whether it may move. */
export interface KinFace {
  readonly state: KinFaceState;
  /** The chat is on screen and this face is one of the two allowed to move. */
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

// Held and dozing faces keep still: only a face with something to show moves.
const STILL: ReadonlySet<Pose> = new Set(["waiting", "dozing"]);

/**
 * Still, it is the library's still face for its pose. Moving, it is that same still face on a
 * wrapper whose transform and opacity Reanimated drives on the UI thread, as on the web: a loop
 * while it works, one finite hop or droop, and at rest single beats with nothing scheduled on the
 * UI thread between them. Nothing moves in the background, under Reduce Motion or off its screen.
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
  const resting = shown === "idle";
  const active = useAppActive();
  const reduceMotion = useReduceMotionEnabled();
  const canMove = props.face.live && active && !reduceMotion;
  const dozing = useKinFaceDozing(
    resting && props.face.live,
    props.face.quietSince ?? null,
    canMove,
  );
  const pose: Pose = resting && dozing ? "dozing" : shown;
  if (!canMove || STILL.has(pose))
    return <Blobatar name={props.seed} size={props.size} expression={POSE[pose]} />;
  return (
    <LiveFace
      seed={props.seed}
      size={props.size}
      pose={pose}
      quietSince={props.face.quietSince ?? null}
    />
  );
}

const EASE = Easing.bezier(0.45, 0, 0.55, 1);
const SWAY = Easing.inOut(Easing.ease);
const SETTLE = Easing.bezier(0.22, 1, 0.36, 1);
const BEAT = { none: 0, tilt: 1, breath: 2 } as const;
const WORKING: ReadonlySet<Pose> = new Set(["thinking", "reading", "writing"]);
/** A working face moves for this long, then holds its pose until the next beat. */
const WORK_BEAT_MS = 400;
const WORK_EVERY_MS = 2400;

function LiveFace(props: {
  readonly seed: string;
  readonly size: number;
  readonly pose: Pose;
  readonly quietSince: string | null;
}) {
  const { pose, size } = props;
  const loop = useSharedValue(0);
  const beat = useSharedValue(0);
  const beatKind = useSharedValue<number>(BEAT.none);
  const lid = useSharedValue(0);
  const resting = pose === "idle";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- plays the pose's beats or its one finite move; Reanimated lives outside React
  useEffect(() => {
    loop.set(0);
    if (pose === "done") loop.set(withTiming(1, { duration: 620, easing: SETTLE }));
    else if (pose === "failed") loop.set(withTiming(1, { duration: 520, easing: SETTLE }));
    if (!WORKING.has(pose)) return () => cancelAnimation(loop);
    // Working is a short beat then stillness, not a loop: every animated frame here is a layout
    // commit, and the still pose already says thinking, reading or writing between beats.
    const nod = () =>
      loop.set(
        withSequence(
          withTiming(1, { duration: WORK_BEAT_MS / 2, easing: SWAY }),
          withTiming(0, { duration: WORK_BEAT_MS / 2, easing: SWAY }),
        ),
      );
    nod();
    const timer = setInterval(nod, WORK_EVERY_MS);
    return () => {
      clearInterval(timer);
      cancelAnimation(loop);
      loop.set(0);
    };
  }, [pose, loop]);

  const [shownAt] = useState(() => Date.now());
  const quietSince = props.quietSince === null ? shownAt : Date.parse(props.quietSince);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the resting face's beat timer: one JS timer between beats, none while it cannot move
  useEffect(() => {
    const beats = createKinFaceBeats("phone", (next) => playBeat(next, { beat, beatKind, lid }));
    beats.update({ moving: resting, quietSince });
    return beats.dispose;
  }, [resting, quietSince, beat, beatKind, lid]);

  const body = useAnimatedStyle(() => {
    const t = loop.get();
    let rotate = 0;
    let translateX = 0;
    let translateY = 0;
    let scaleX = 1;
    let scaleY = 1;
    if (pose === "thinking") rotate = -5 * t;
    else if (pose === "reading") {
      rotate = 4 * t;
      translateY = (0.75 / 24) * size * t;
    } else if (pose === "writing") {
      scaleX = 1 + 0.05 * t;
      scaleY = 1 - 0.04 * t;
    } else if (pose === "done") {
      translateY = interpolate(t, [0, 0.35, 0.7, 1], [0, -0.18 * size, 0, 0]);
      scaleX = interpolate(t, [0, 0.35, 0.7, 1], [1, 0.96, 1.06, 1]);
      scaleY = interpolate(t, [0, 0.35, 0.7, 1], [1, 1.05, 0.95, 1]);
    } else if (pose === "failed") {
      translateY = 0.06 * size * t;
      scaleX = 1 + 0.02 * t;
      scaleY = 1 - 0.03 * t;
    } else {
      const b = beat.get();
      if (beatKind.get() === BEAT.tilt) {
        rotate = interpolate(b, [0, 0.22, 0.72, 1], [0, -8, -8, 0]);
        translateX = interpolate(b, [0, 0.22, 0.72, 1], [0, -0.5, -0.5, 0]);
      } else if (beatKind.get() === BEAT.breath) {
        scaleX = interpolate(b, [0, 0.5, 1], [1, 1.045, 1]);
        scaleY = interpolate(b, [0, 0.5, 1], [1, 0.965, 1]);
      }
    }
    return {
      transform: [
        { translateY: size * 0.35 },
        { translateX },
        { translateY },
        { rotate: `${rotate}deg` },
        { scaleX },
        { scaleY },
        { translateY: -size * 0.35 },
      ],
    };
  });
  const lidStyle = useAnimatedStyle(() => ({ opacity: lid.get() }));

  return (
    <Animated.View style={[{ width: size, height: size }, body]}>
      <Blobatar name={props.seed} size={size} expression={POSE[pose]} />
      {resting ? (
        <Animated.View style={[{ position: "absolute", top: 0, left: 0 }, lidStyle]}>
          <Blobatar name={props.seed} size={size} expression={shut} />
        </Animated.View>
      ) : null}
    </Animated.View>
  );
}

/** One beat, a single finite animation on the wrapper or the lid; a cancel lands on the still pose. */
function playBeat(
  next: KinFaceBeat,
  values: {
    readonly beat: SharedValue<number>;
    readonly beatKind: SharedValue<number>;
    readonly lid: SharedValue<number>;
  },
) {
  const { beat, beatKind, lid } = values;
  if (next === "blink") {
    lid.set(
      withSequence(
        withTiming(1, { duration: 60 }),
        withTiming(1, { duration: 42 }),
        withTiming(0, { duration: 68 }),
      ),
    );
  } else {
    beatKind.set(next === "tilt" ? BEAT.tilt : BEAT.breath);
    beat.set(0);
    beat.set(withTiming(1, { duration: next === "tilt" ? 1500 : 2400, easing: EASE }));
  }
  return {
    cancel: () => {
      cancelAnimation(beat);
      cancelAnimation(lid);
      beat.set(0);
      lid.set(0);
    },
  };
}
