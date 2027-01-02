import { useAtomValue } from "@effect/atom-react";
import { compactBeforeSendTokens } from "@t3tools/client-runtime/state/context-window";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerConfig } from "@t3tools/contracts/server";
import { formatTokens } from "@t3tools/shared/usageFormat";
import * as Atom from "effect/reactivity/Atom";
import { Text, View } from "nitro-ui-renderer";
import { memo } from "react";

import { keepFullHistoryAtom, setKeepFullHistory } from "../../state/composerDrafts.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";

const NO_THREAD = Atom.make(null);

type Thread = NonNullable<
  ReturnType<typeof environmentThreadDetails.threadAtom> extends Atom.Atom<infer Value>
    ? Value
    : never
>;

interface CompactionInputs {
  readonly selection: ModelSelection | null;
  readonly config: Pick<ServerConfig, "providers" | "settings"> | null;
  /** No run, queued message or compaction is under way. */
  readonly idle: boolean;
}

function tokensFor(
  thread: Thread | null,
  inputs: CompactionInputs,
  text: string,
  now: string,
): number | null {
  if (thread === null || inputs.selection === null || inputs.config === null) return null;
  return compactBeforeSendTokens({
    projection: thread.projection,
    visibleTurnItems: thread.projection.visibleTurnItems,
    selection: inputs.selection,
    providers: inputs.config.providers,
    settings: inputs.config.settings,
    text,
    threadIdle: inputs.idle,
    now,
  });
}

/**
 * apps/mobile's compact-before-send: the history tokens a plain send into this idle thread
 * compacts first (web's "When you return"), or null when it sends as is, and whether the user
 * chose to keep the full history this time.
 */
export function useCompactBeforeSend(
  threadRef: ScopedThreadRef,
  composerKey: string,
  inputs: CompactionInputs & { readonly enabled: boolean },
) {
  const nowMs = useNowMinuteMs();
  const active = inputs.enabled && inputs.idle;
  // Only a send into an idle thread can compact first, so the rows are read only then.
  const tokens = useAtomValue(
    active ? environmentThreadDetails.threadAtom(threadRef) : NO_THREAD,
    (thread) => (active ? tokensFor(thread, inputs, "", new Date(nowMs).toISOString()) : null),
  );
  const keepFullHistory = useAtomValue(keepFullHistoryAtom(composerKey));
  return {
    tokens,
    keepFullHistory,
    /** The opt-out as it stands now; the composer stays up during uploads, so it can change. */
    readKeepFullHistory: (): boolean => appAtomRegistry.get(keepFullHistoryAtom(composerKey)),
    /** Whether sending `text` now compacts first; checked at the exact send time. */
    compactsOnSend: (text: string, keepFullHistory: boolean): boolean =>
      tokens !== null &&
      !keepFullHistory &&
      tokensFor(
        appAtomRegistry.get(environmentThreadDetails.threadAtom(threadRef)),
        inputs,
        text,
        new Date().toISOString(),
      ) !== null,
  };
}

const HEIGHT = 40;
const ICON = 14;
const GAP = 5;
const PADDING = 6;
// Large enough that the chip, which shrinks at 1, keeps every pixel until the count has gone.
const GIVES_WAY_FIRST = 100_000;
const COUNT_SLOT = {
  flexDirection: "row",
  flexWrap: "wrap",
  alignItems: "center",
  height: HEIGHT,
  flexShrink: 1,
  minWidth: 0,
  // The gap goes with the count, or the collapsed control would keep it beside the icon.
  marginLeft: -GAP,
  // Clips like "hidden", and has the count measured at its full width: otherwise it is squeezed
  // into the slot and never wraps.
  overflow: "scroll",
} as const;
const STRUT = { width: 0, height: HEIGHT } as const;
const COUNT = { marginLeft: GAP } as const;

/** apps/mobile's compact control by the model chip: highlighted while the next send compacts. */
export const CompactBeforeSendControl = memo(function CompactBeforeSendControl(props: {
  readonly composerKey: string;
  readonly tokens: number;
  readonly keepFullHistory: boolean;
  readonly enabled: boolean;
  /** The count drops out whole, leaving the icon, before the model chip beside it truncates. */
  readonly countGivesWay: boolean;
}) {
  const theme = useTheme();
  const label = formatTokens(props.tokens);
  const compacts = !props.keepFullHistory;
  const color = compacts ? theme.foreground : theme.muted;
  return (
    <Pressable
      onPress={() => {
        if (props.enabled) setKeepFullHistory(props.composerKey, compacts);
      }}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: GAP,
        height: HEIGHT,
        paddingLeft: PADDING,
        paddingRight: PADDING,
        flexShrink: props.countGivesWay ? GIVES_WAY_FIRST : 0,
        minWidth: ICON + 2 * PADDING,
      }}
      style={{ opacity: props.enabled ? 1 : 0.45 }}
    >
      <Icon
        name="arrow.down.right.and.arrow.up.left"
        size={ICON}
        color={compacts ? theme.foreground : theme.iconSubtle}
      />
      {/* A count too wide for its slot wraps below the strut's line, which the slot clips. */}
      <View layout={COUNT_SLOT}>
        <View layout={STRUT} />
        <Text
          fontSize={13}
          fontWeight="medium"
          color={color}
          numberOfLines={1}
          iosRenderer="label"
          layout={COUNT}
        >
          {label}
        </Text>
      </View>
    </Pressable>
  );
});
