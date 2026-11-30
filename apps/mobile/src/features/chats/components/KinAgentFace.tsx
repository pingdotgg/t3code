import { Blobatar } from "@blobatar/react-native";
import { AnimatedBlobatar } from "@blobatar/react-native/animated";
import type { KinFaceState, KinFaceTurn } from "@t3tools/client-runtime/kin/kinFaces";
import type { KinMessage } from "@t3tools/contracts";
import { useKinFaceDozing, useKinShownFace } from "@t3tools/client-runtime/kin/react/kinFaceHooks";
import type { Expression } from "blobatar";
import { happy, idle, sad, sleepy, smug, thinking, unsure } from "blobatar/expression";
import { useEffect } from "react";
import Animated, {
  Easing,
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

// Held, failed and dozing faces keep still: only a face with something to show moves.
const STILL: ReadonlySet<Pose> = new Set(["waiting", "failed", "dozing"]);

/**
 * Moving, the library's own idle layer runs on the UI thread through Reanimated, with no React
 * render per frame. Its frame callback never stops while mounted, so a face that should not move
 * is the still blobatar instead: in the background, under Reduce Motion, and off its screen.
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
  const dozing = useKinFaceDozing(
    resting && props.face.live,
    props.face.quietSince ?? null,
    props.face.live && active && !reduceMotion,
  );
  const pose: Pose = resting && dozing ? "dozing" : shown;
  const moving = props.face.live && active && !reduceMotion && !STILL.has(pose);
  const hop = useHop(moving && pose === "done");
  if (!moving) return <Blobatar name={props.seed} size={props.size} expression={POSE[pose]} />;
  return (
    <Animated.View style={hop}>
      <AnimatedBlobatar name={props.seed} size={props.size} expression={POSE[pose]} animate />
    </Animated.View>
  );
}

/** One happy hop on the UI thread when a turn's reply lands. */
function useHop(on: boolean) {
  const lift = useSharedValue(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts a one-shot Reanimated hop; Reanimated lives outside React
  useEffect(() => {
    if (!on) return;
    lift.set(
      withSequence(
        withTiming(1, { duration: 220, easing: Easing.out(Easing.cubic) }),
        withTiming(0, { duration: 400, easing: Easing.bezier(0.22, 1, 0.36, 1) }),
      ),
    );
  }, [on, lift]);
  return useAnimatedStyle(() => ({ transform: [{ translateY: -4 * lift.get() }] }));
}
