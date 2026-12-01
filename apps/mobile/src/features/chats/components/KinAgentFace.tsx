import { Blobatar } from "@blobatar/react-native";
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
import { type ReactNode, useEffect, useMemo, useState } from "react";
import Animated, {
  cancelAnimation,
  Easing,
  type SharedValue,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withTiming,
} from "react-native-reanimated";
import { View } from "react-native";
import { SvgXml } from "react-native-svg";

import { useAppActive, useReduceMotionEnabled } from "../../../lib/appState";

/** An agent's face on an open chat: what it is doing, and whether it may move. */
export interface KinFace {
  readonly state: KinFaceState;
  /** The chat is on screen and this face is one of the two allowed to move. */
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
 * Still, it is the library's still face for its pose. Moving, it is a small creature: its body
 * and its eyes drawn as two still layers whose transforms Reanimated drives on the UI thread, one
 * gesture at a time with a rest between. Nothing moves in the background, under Reduce Motion or
 * off its screen; then the face is still and only its pose changes.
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
  const pose: KinFacePose = resting && dozing ? "dozing" : shown;
  return (
    <KinFitted seed={props.seed} size={props.size}>
      {(frame) =>
        canMove ? (
          <LiveFace seed={props.seed} frame={frame} pose={pose} />
        ) : (
          <Blobatar name={props.seed} size={frame.drawn} expression={POSE[pose]} />
        )
      }
    </KinFitted>
  );
}

/** A still blobatar whose body, not its square, fills `size`: a header's group or agent. */
export function KinFittedBlobatar(props: { readonly seed: string; readonly size: number }) {
  return (
    <KinFitted seed={props.seed} size={props.size}>
      {(frame) => <Blobatar name={props.seed} size={frame.drawn} />}
    </KinFitted>
  );
}

function KinFitted(props: {
  readonly seed: string;
  readonly size: number;
  readonly children: (frame: KinFaceFrame) => ReactNode;
}) {
  const frame = useMemo(
    () => kinFaceFrame(blobatar(props.seed, { size: 100 }), props.size),
    [props.seed, props.size],
  );
  return (
    <View style={{ width: props.size, height: props.size }}>
      <View
        style={{
          position: "absolute",
          left: frame.left,
          top: frame.top,
          width: frame.drawn,
          height: frame.drawn,
        }}
      >
        {props.children(frame)}
      </View>
    </View>
  );
}

const EASE: Record<KinFaceEase, ReturnType<typeof Easing.bezier>> = {
  linear: Easing.bezier(0, 0, 1, 1),
  in: Easing.bezier(0.5, 0, 0.75, 0),
  out: Easing.bezier(0.25, 1, 0.5, 1),
  inOut: Easing.bezier(0.45, 0, 0.55, 1),
  back: Easing.bezier(0.34, 1.56, 0.64, 1),
};
const SETTLE = Easing.bezier(0.34, 1.4, 0.64, 1);

const CHANNELS = ["x", "y", "r", "sx", "sy"] as const;
type Channel = (typeof CHANNELS)[number];
const AT_REST: Record<Channel, number> = { x: 0, y: 0, r: 0, sx: 1, sy: 1 };

/** One layer's transform as five shared values, so a gesture moves only what it names. */
function useLayer() {
  const x = useSharedValue(0);
  const y = useSharedValue(0);
  const r = useSharedValue(0);
  const sx = useSharedValue(1);
  const sy = useSharedValue(1);
  return useMemo(() => ({ x, y, r, sx, sy }), [x, y, r, sx, sy]);
}
type Layer = ReturnType<typeof useLayer>;

/** A layer's transform about its centre, its steps in the frame's stage units. */
function useLayerStyle(layer: Layer, frame: KinFaceFrame) {
  const unit = frame.unit;
  return useAnimatedStyle(() => ({
    transform: [
      { translateX: layer.x.get() * unit },
      { translateY: layer.y.get() * unit },
      { rotate: `${layer.r.get()}deg` },
      { scaleX: layer.sx.get() },
      { scaleY: layer.sy.get() },
    ],
  }));
}

function LiveFace(props: {
  readonly seed: string;
  readonly frame: KinFaceFrame;
  readonly pose: KinFacePose;
}) {
  const { pose, frame } = props;
  const size = frame.drawn;
  const art = useMemo(
    () => kinFaceLayers(blobatar(props.seed, { size, expression: POSE[pose] })),
    [props.seed, size, pose],
  );
  const restBody = useLayer();
  const restEyes = useLayer();
  const body = useLayer();
  const eyes = useLayer();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- settles the layers into the new pose's resting tilt or slump; Reanimated lives outside React
  useEffect(() => {
    const rest = KIN_FACE_REST[pose];
    settle(restBody, rest.body);
    settle(restEyes, rest.eyes);
  }, [pose, restBody, restEyes]);

  const [seed] = useState(() => kinFaceSeed(props.seed));
  const [motion] = useState(() =>
    createKinFaceMotion(seed, (gesture) => playGesture(gesture, body, eyes)),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- gestures while mounted (mounted only while the face can move); its timer goes with it
  useEffect(() => {
    motion.update({ moving: true, pose });
  }, [motion, pose]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stops the gesture timer and any gesture in flight when the face goes
  useEffect(() => () => motion.dispose(), [motion]);

  const restBodyStyle = useLayerStyle(restBody, frame);
  const bodyStyle = useLayerStyle(body, frame);
  const restEyesStyle = useLayerStyle(restEyes, frame);
  const eyesStyle = useLayerStyle(eyes, frame);
  const fill = { position: "absolute", top: 0, left: 0, width: size, height: size } as const;

  return (
    <Animated.View style={[{ width: size, height: size }, restBodyStyle]}>
      <Animated.View style={[fill, bodyStyle]}>
        <SvgXml xml={art.body} width={size} height={size} />
        {art.eyes === null ? null : (
          <Animated.View style={[fill, restEyesStyle]}>
            <Animated.View style={[fill, eyesStyle]}>
              <SvgXml xml={art.eyes} width={size} height={size} />
            </Animated.View>
          </Animated.View>
        )}
      </Animated.View>
    </Animated.View>
  );
}

function settle(layer: Layer, to: KinFaceTransform) {
  for (const channel of CHANNELS)
    layer[channel].set(
      withTiming(to[channel] ?? AT_REST[channel], { duration: 480, easing: SETTLE }),
    );
}

/** One channel of a gesture as a sequence of timed segments, or null when it never moves. */
function sequenceOf(
  keys: ReadonlyArray<KinFaceKey>,
  layer: "body" | "eyes",
  channel: Channel,
  ms: number,
) {
  const values = keys.map((key) => key[layer]?.[channel] ?? AT_REST[channel]);
  if (values.every((value) => value === AT_REST[channel])) return null;
  const steps = keys.slice(1).map((key, index) =>
    withTiming(values[index + 1]!, {
      duration: (key.t - keys[index]!.t) * ms,
      easing: EASE[key.ease ?? "inOut"],
    }),
  );
  return withSequence(...steps);
}

/** One gesture on the body and the eyes, transform only; a cancel lands on the resting pose. */
function playGesture(name: KinFaceGestureName, body: Layer, eyes: Layer) {
  const { ms, keys } = KIN_FACE_GESTURES[name];
  const moved: SharedValue<number>[] = [];
  for (const [layer, values] of [
    ["body", body],
    ["eyes", eyes],
  ] as const)
    for (const channel of CHANNELS) {
      const sequence = sequenceOf(keys, layer, channel, ms);
      if (sequence === null) continue;
      values[channel].set(AT_REST[channel]);
      values[channel].set(sequence);
      moved.push(values[channel]);
    }
  return {
    cancel: () => {
      for (const value of moved) cancelAnimation(value);
      for (const [values] of [[body], [eyes]] as const)
        for (const channel of CHANNELS) values[channel].set(AT_REST[channel]);
    },
  };
}
