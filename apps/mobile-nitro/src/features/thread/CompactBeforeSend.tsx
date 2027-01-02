import { useAtomValue } from "@effect/atom-react";
import { compactBeforeSendTokens } from "@t3tools/client-runtime/state/context-window";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerConfig } from "@t3tools/contracts/server";
import { formatTokens } from "@t3tools/shared/usageFormat";
import * as Atom from "effect/reactivity/Atom";
import { Text } from "nitro-ui-renderer";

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

/** The control's width before layout: its padding, icon, gap and about 0.55 em per character. */
export function compactBeforeSendWidth(tokens: number): number {
  return 12 + 14 + 5 + formatTokens(tokens).length * 0.55 * 13;
}

/** apps/mobile's compact control by the model chip: highlighted while the next send compacts. */
export function CompactBeforeSendControl(props: {
  readonly composerKey: string;
  readonly tokens: number;
  readonly keepFullHistory: boolean;
  readonly enabled: boolean;
  /** Gives way to the message field beside it. */
  readonly shrinks: boolean;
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
        gap: 5,
        height: 40,
        paddingLeft: 6,
        paddingRight: 6,
        flexShrink: props.shrinks ? 1 : 0,
      }}
      style={{ opacity: props.enabled ? 1 : 0.45 }}
    >
      <Icon
        name="arrow.down.right.and.arrow.up.left"
        size={14}
        color={compacts ? theme.foreground : theme.iconSubtle}
      />
      <Text
        fontSize={13}
        fontWeight="medium"
        color={color}
        numberOfLines={1}
        iosRenderer="label"
        layout={{ flexShrink: 1 }}
      >
        {label}
      </Text>
    </Pressable>
  );
}
