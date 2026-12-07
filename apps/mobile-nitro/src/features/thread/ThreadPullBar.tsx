import { PULL_THRESHOLD } from "@t3tools/client-runtime/pull-action-wheel";
import {
  THREAD_PULL_DEFAULT_INDEX,
  THREAD_PULL_DIRECTIONS,
  type ThreadPullSettings,
} from "@t3tools/client-runtime/thread-pull-settings";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { Platform } from "nitro-ui-core";
import { isLiquidGlassSupported, LiquidGlassView } from "nitro-ui-glass";
import { AnimationCurve, Text, View, type ViewRef } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import {
  PULL_STAGE_EMERGING,
  PULL_STAGE_HIDDEN,
  PULL_STAGE_OPEN,
  type PullBarView,
  type PullController,
} from "./threadPull.ts";
import {
  runThreadPullAction,
  threadPullBarActions,
  threadPullEnabledMask,
  type ThreadPullAction,
} from "./threadPullActions.ts";

type Animatable = Pick<
  ViewRef,
  "opacity" | "setScale" | "setTranslation" | "animate" | "animateSpring"
>;
type Animator = ReturnType<ViewRef["animate"]>;

const GLASS = Platform.OS === "ios" && isLiquidGlassSupported;
const COUNT = THREAD_PULL_DIRECTIONS.length;
const GAP_ABOVE_COMPOSER = 12;
const DISABLED_OPACITY = 0.35;

const ITEM = 68;
const BAR_HEIGHT = 56;
const BAR_PADDING = 4;
const BAR_WIDTH = COUNT * ITEM + BAR_PADDING * 2;
const LENS_GROW = 8;
const LENS_READY_SWELL = 6;
const LENS_HIDDEN_SHRINK = 16;
const LENS_WIDTH = ITEM + LENS_GROW;
const LENS_HEIGHT = BAR_HEIGHT + LENS_GROW;
const STACK_HEIGHT = BAR_HEIGHT + LENS_GROW + LENS_READY_SWELL;

const TOOL_WIDTH = 64;
const TOOL_HEIGHT = 56;
const TOOL_INSET = 4;
const TOOLBAR_HEIGHT = TOOL_HEIGHT + TOOL_INSET * 2;
const TONAL_ALPHA = 0.18;

const INITIAL_VIEW: PullBarView = {
  stage: PULL_STAGE_HIDDEN,
  selected: -1,
  shown: THREAD_PULL_DEFAULT_INDEX,
  ready: false,
  enabledMask: 0,
};

const LOOK = GLASS
  ? { fadeFrom: 0.15, fadeTo: 0.45, scales: true, height: STACK_HEIGHT }
  : { fadeFrom: 0.15, fadeTo: 0.35, scales: false, height: TOOLBAR_HEIGHT };

function clamp01(value: number) {
  return Math.min(Math.max(value, 0), 1);
}

/** The bar rises from below and grows from its bottom edge as the pull goes on. */
function applyDistance(view: Animatable, distance: number) {
  const progress = clamp01(distance / PULL_THRESHOLD);
  const scale = LOOK.scales ? 0.8 + 0.2 * progress : 1;
  view.opacity = clamp01(
    (distance - PULL_THRESHOLD * LOOK.fadeFrom) / (PULL_THRESHOLD * (LOOK.fadeTo - LOOK.fadeFrom)),
  );
  view.setScale(scale, scale, 1);
  view.setTranslation(
    0,
    -GAP_ABOVE_COMPOSER + 20 * (1 - progress) + (LOOK.height / 2) * (1 - scale),
    0,
  );
}

function isEnabled(view: PullBarView, index: number) {
  return (view.enabledMask & (1 << index)) !== 0;
}

function tonePalette(theme: Theme) {
  return {
    tone: {
      primary: theme.primary,
      success: theme.online,
      warning: theme.warningForeground,
      neutral: theme.foreground,
    },
    onFill: {
      primary: theme.primaryForeground,
      success: theme.screen,
      warning: theme.screen,
      neutral: theme.screen,
    },
  };
}

/** Moves the glass lens to the pick and swells it once the pull is ready, like a pressed button. */
function animateLens(lens: Animatable, view: PullBarView) {
  const visible = view.selected >= 0;
  const tinted = visible && view.ready && isEnabled(view, view.shown);
  const shrink = visible ? 0 : LENS_HIDDEN_SHRINK;
  const swell = tinted ? LENS_READY_SWELL : 0;
  return lens.animateSpring(0.42, 0.72, () => {
    lens.setTranslation((view.shown - (COUNT - 1) / 2) * ITEM, 0, 0);
    lens.setScale(
      (LENS_WIDTH + swell - shrink) / LENS_WIDTH,
      (LENS_HEIGHT + swell - shrink) / LENS_HEIGHT,
      1,
    );
  });
}

/** The plain bar settles from 80% to full size as the pull opens, from its bottom edge. */
function animateToolbar(toolbar: Animatable, stage: number) {
  const scale = stage === PULL_STAGE_OPEN ? 1 : stage === PULL_STAGE_EMERGING ? 0.9 : 0.8;
  return toolbar.animateSpring(0.35, 0.8, () => {
    toolbar.setScale(scale, scale, 1);
    toolbar.setTranslation(0, (TOOLBAR_HEIGHT / 2) * (1 - scale), 0);
  });
}

/**
 * apps/mobile's pull bar, above the composer: the chosen actions, picked by the pull's lean and
 * filled once letting go would run it. It never takes touches.
 */
export function ThreadPullBar(props: {
  readonly controller: PullController;
  readonly threadRef: ScopedThreadRef;
  readonly onReturnToList: (() => void) | undefined;
  readonly settings: ThreadPullSettings;
  readonly pinned: boolean;
}) {
  const theme = useTheme();
  const [view, setView] = useState(INITIAL_VIEW);
  const actions = threadPullBarActions(props.settings, props.pinned);
  const shown = actions[view.shown];
  const lensTint =
    view.selected >= 0 && view.ready && shown != null && isEnabled(view, view.shown)
      ? tonePalette(theme).tone[shown.tone]
      : undefined;
  const latest = useRef({
    threadRef: props.threadRef,
    onReturnToList: props.onReturnToList,
    actions,
    snooze: props.settings.snooze,
  });
  useLayoutEffect(() => {
    latest.current = {
      threadRef: props.threadRef,
      onReturnToList: props.onReturnToList,
      actions,
      snooze: props.settings.snooze,
    };
  });
  const accent = useRef<Animatable | null>(null);
  const { controller } = props;

  const attach = useCallback(
    (root: Animatable | null) => {
      if (root === null) return;
      let animator: Animator | null = null;
      let accentAnimator: Animator | null = null;
      let stage = PULL_STAGE_HIDDEN;
      applyDistance(root, 0);
      const detach = controller.attach({
        count: COUNT,
        defaultIndex: THREAD_PULL_DEFAULT_INDEX,
        enabledMask: () =>
          threadPullEnabledMask(
            latest.current.actions,
            latest.current.threadRef,
            latest.current.snooze,
            latest.current.onReturnToList !== undefined,
          ),
        distance: (distance) => {
          animator?.stopAnimation(true);
          animator = null;
          applyDistance(root, distance);
        },
        view: (next) => {
          setView(next);
          const target = accent.current;
          if (target === null) return;
          if (GLASS || next.stage !== stage) {
            accentAnimator?.stopAnimation(true);
            accentAnimator = GLASS ? animateLens(target, next) : animateToolbar(target, next.stage);
            accentAnimator.startAnimation();
          }
          stage = next.stage;
        },
        release: (durationMs) => {
          animator?.stopAnimation(true);
          animator = root.animate(durationMs / 1000, AnimationCurve.EaseOut, () =>
            applyDistance(root, 0),
          );
          animator.startAnimation();
        },
        run: (index) => {
          const action = latest.current.actions[index];
          if (action == null) return;
          runThreadPullAction(
            action.id,
            latest.current.threadRef,
            latest.current.snooze,
            latest.current.onReturnToList,
          );
        },
      });
      return detach;
    },
    [controller],
  );

  const attachAccent = useCallback((target: Animatable | null) => {
    accent.current = target;
    if (target === null) return;
    if (GLASS) {
      target.setScale(
        (LENS_WIDTH - LENS_HIDDEN_SHRINK) / LENS_WIDTH,
        (LENS_HEIGHT - LENS_HIDDEN_SHRINK) / LENS_HEIGHT,
        1,
      );
      target.setTranslation(0, 0, 0);
    } else {
      target.setScale(0.8, 0.8, 1);
      target.setTranslation(0, (TOOLBAR_HEIGHT / 2) * 0.2, 0);
    }
  }, []);

  return (
    <View
      ref={attach}
      isUserInteractionEnabled={false}
      layout={{
        position: "absolute",
        left: 0,
        right: 0,
        bottom: "100%",
        height: LOOK.height,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {GLASS ? (
        <View
          layout={{
            width: BAR_WIDTH,
            height: STACK_HEIGHT,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <LiquidGlassView
            interactive={false}
            isUserInteractionEnabled={false}
            style={{ cornerRadius: BAR_HEIGHT / 2 }}
            layout={{
              position: "absolute",
              left: 0,
              top: (STACK_HEIGHT - BAR_HEIGHT) / 2,
              width: BAR_WIDTH,
              height: BAR_HEIGHT,
            }}
          />
          <View
            ref={attachAccent}
            layout={{
              position: "absolute",
              left: 0,
              right: 0,
              top: 0,
              bottom: 0,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <LiquidGlassView
              interactive={false}
              isUserInteractionEnabled={false}
              effect={view.selected < 0 ? "none" : lensTint === undefined ? "clear" : "regular"}
              tintColor={lensTint}
              style={{ cornerRadius: LENS_HEIGHT / 2 }}
              layout={{ width: LENS_WIDTH, height: LENS_HEIGHT }}
            />
          </View>
          <View layout={{ flexDirection: "row" }}>
            {actions.map((action, index) =>
              action === null ? (
                <View
                  key={THREAD_PULL_DIRECTIONS[index]}
                  layout={{ width: ITEM, height: BAR_HEIGHT }}
                />
              ) : (
                <GlassItem key={action.id} view={view} action={action} index={index} />
              ),
            )}
          </View>
        </View>
      ) : (
        <View
          ref={attachAccent}
          style={{
            background: theme.composerSurface,
            borderColor: theme.composerBorder,
            cornerRadius: TOOLBAR_HEIGHT / 2,
            ...(Platform.OS === "ios"
              ? {
                  boxShadow: [
                    { offsetX: 0, offsetY: 6, blurRadius: 28, color: theme.composerShadow },
                  ],
                }
              : {}),
          }}
          layout={{
            flexDirection: "row",
            height: TOOLBAR_HEIGHT,
            padding: TOOL_INSET,
            borderWidth: 1,
          }}
        >
          {actions.map((action, index) =>
            action === null ? (
              <View
                key={THREAD_PULL_DIRECTIONS[index]}
                layout={{ width: TOOL_WIDTH, height: TOOL_HEIGHT }}
              />
            ) : (
              <PlainItem key={action.id} view={view} action={action} index={index} />
            ),
          )}
        </View>
      )}
    </View>
  );
}

function GlassItem(props: {
  readonly view: PullBarView;
  readonly action: ThreadPullAction;
  readonly index: number;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { tone, onFill } = tonePalette(theme);
  const { view, action, index } = props;
  const enabled = isEnabled(view, index);
  const picked = view.selected === index;
  const ready = picked && view.ready && enabled;
  const symbolColor = ready ? onFill[action.tone] : picked ? tone[action.tone] : theme.foreground;
  const labelColor = ready ? onFill[action.tone] : picked ? tone[action.tone] : theme.muted;
  return (
    <View
      style={{ opacity: enabled ? 1 : DISABLED_OPACITY }}
      layout={{
        width: ITEM,
        height: BAR_HEIGHT,
        alignItems: "center",
        justifyContent: "center",
        gap: 2,
      }}
    >
      <Icon name={action.icon} size={19} color={symbolColor} />
      <Text fontSize={10} fontWeight="semibold" color={labelColor} numberOfLines={1}>
        {m(action.label)}
      </Text>
    </View>
  );
}

function PlainItem(props: {
  readonly view: PullBarView;
  readonly action: ThreadPullAction;
  readonly index: number;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { tone, onFill } = tonePalette(theme);
  const { view, action, index } = props;
  const enabled = isEnabled(view, index);
  const picked = view.stage === PULL_STAGE_OPEN && view.selected === index;
  const ready = picked && view.ready && enabled;
  const color = tone[action.tone];
  const content = ready ? onFill[action.tone] : picked ? color : theme.foreground;
  return (
    <View
      style={{
        opacity: enabled ? 1 : DISABLED_OPACITY,
        cornerRadius: TOOL_HEIGHT / 2,
        background: ready ? color : themeColorWithAlpha(color, picked ? TONAL_ALPHA : 0),
      }}
      layout={{
        width: TOOL_WIDTH,
        height: TOOL_HEIGHT,
        alignItems: "center",
        justifyContent: "center",
        gap: 2,
      }}
    >
      <Icon name={action.icon} size={22} color={content} />
      <Text fontSize={12} fontWeight="medium" color={content} numberOfLines={1}>
        {m(action.label)}
      </Text>
    </View>
  );
}
