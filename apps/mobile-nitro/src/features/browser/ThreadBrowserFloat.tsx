import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import { previewPdfAssetUrl } from "@t3tools/shared/preview";
import { msg } from "gt-i18n";
import { useState } from "react";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useThreadServerBrowserTabs } from "../../state/preview.ts";
import { environmentSession } from "../../state/server.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { browserTabTitle } from "./browserTabs.ts";
import { PreviewStream } from "./PreviewStream.tsx";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";

const PLAYER_LONG_SIDE = 184;

/**
 * apps/mobile's ThreadBrowserFloat: when the agent reveals a browser tab, a small live player of
 * it floats over the thread; tapping it opens the browser, the x dismisses it.
 */
export function ThreadBrowserFloat(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Whether the environment serves browser tabs. */
  readonly enabled: boolean;
  readonly onOpen: (tabId: string) => void;
}) {
  // Read here rather than by the thread screen, so a list read re-renders only the float.
  const { tabs, loaded } = useThreadServerBrowserTabs(props);
  const [tabId, setTabId] = useState<string | null>(null);
  // The reveal requests already seen, so only a tab revealed after the first list pops the player.
  const [seen, setSeen] = useState<{
    readonly tabs: ReadonlyArray<PreviewSessionSnapshot>;
    readonly reveals: ReadonlyMap<string, string | undefined>;
  } | null>(null);
  if (loaded && seen?.tabs !== tabs) {
    setSeen({ tabs, reveals: new Map(tabs.map((tab) => [tab.tabId, tab.revealRequest?.id])) });
    const previous = seen?.reveals;
    const opened =
      previous === undefined
        ? undefined
        : tabs.findLast(
            (tab) =>
              tab.reveal === true &&
              (tab.revealRequest
                ? previous.get(tab.tabId) !== tab.revealRequest.id
                : !previous.has(tab.tabId)),
          );
    if (opened !== undefined) setTabId(opened.tabId);
  }
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const tab = tabs.find((entry) => entry.tabId === tabId) ?? null;
  if (!tab || !focused) return null;
  return (
    <FloatingBrowserPlayer
      environmentId={props.environmentId}
      threadId={props.threadId}
      tab={tab}
      live={foreground}
      onOpen={() => {
        setTabId(null);
        props.onOpen(tab.tabId);
      }}
      onClose={() => setTabId(null)}
    />
  );
}

function FloatingBrowserPlayer(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly tab: PreviewSessionSnapshot;
  readonly live: boolean;
  readonly onOpen: () => void;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const insets = useSafeArea("top", "right");
  const prepared = useAtomValue(
    environmentSession.preparedConnectionValueAtom(props.environmentId),
  );
  const httpBaseUrl = prepared._tag === "Some" ? prepared.value.httpBaseUrl : null;
  const [viewport, setViewport] = useState<{ width: number; height: number } | null>(null);
  const aspect = Math.min(Math.max(viewport ? viewport.width / viewport.height : 16 / 10, 0.5), 2);
  const width = aspect >= 1 ? PLAYER_LONG_SIDE : Math.round(PLAYER_LONG_SIDE * aspect);
  const height = Math.round(width / aspect);
  return (
    <View
      layout={{
        position: "absolute",
        top: insets.top + 8,
        right: insets.right + 12,
        width,
        height,
        overflow: "hidden",
        borderWidth: 1,
      }}
      style={{
        background: theme.sheet,
        borderColor: theme.border,
        cornerRadius: 16,
      }}
    >
      <Pressable
        onPress={props.onOpen}
        accessibilityTitle={m(msg`Open browser, ${{ title: browserTabTitle(props.tab, m) }}`)}
        layout={{ flex: 1 }}
      >
        <View layout={{ flex: 1 }} isUserInteractionEnabled={false}>
          <PreviewStream
            environmentId={props.environmentId}
            threadId={props.threadId}
            tabId={props.tab.tabId}
            pdfUri={
              props.tab.navStatus._tag === "Success"
                ? previewPdfAssetUrl(props.tab.navStatus.url, httpBaseUrl)
                : null
            }
            interactive={false}
            background={theme.sheet}
            compact
            paused={!props.live}
            onViewport={setViewport}
            onGone={props.onClose}
          />
        </View>
      </Pressable>
      <Pressable
        onPress={props.onClose}
        accessibilityTitle={m(msg("Close floating preview"))}
        layout={{
          position: "absolute",
          top: 6,
          right: 6,
          width: 24,
          height: 24,
          alignItems: "center",
          justifyContent: "center",
        }}
        style={{ background: "rgba(0,0,0,0.55)", cornerRadius: 12 }}
      >
        <Icon name="xmark" size={11} color="#ffffff" />
      </Pressable>
    </View>
  );
}
