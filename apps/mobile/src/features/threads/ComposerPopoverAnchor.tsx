import type { ReactNode } from "react";
import { useEffect } from "react";
import { View } from "react-native";

import { useComposerPopoverHost } from "./ComposerPopoverHost";
import { ScrawlMask } from "../files/scrawl/ScrawlPrivacy";

export function ComposerPopoverAnchor(props: {
  readonly children: ReactNode;
  /** For content that is not interactive: touches around and on it reach what is underneath. */
  readonly passthrough?: boolean;
}) {
  const popoverHeight = useComposerPopoverHost()?.popoverHeight;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resets the popover host's shared height value when the anchor unmounts
  useEffect(
    () => () => {
      popoverHeight?.set(0);
    },
    [popoverHeight],
  );
  return (
    <View
      pointerEvents={props.passthrough ? "none" : "box-none"}
      className="absolute inset-x-0 bottom-full z-10 mb-2"
      onLayout={(event) => {
        popoverHeight?.set(event.nativeEvent.layout.height);
      }}
    >
      {props.children}
      <ScrawlMask />
    </View>
  );
}
