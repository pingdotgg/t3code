import {
  Children,
  cloneElement,
  Fragment,
  isValidElement,
  type ReactNode,
  useEffect,
  useState,
} from "react";
import {
  ListDataSource,
  List,
  type ListRenderers,
  type RefreshControl,
  ScrollView,
  ScrollViewContent,
  View,
} from "nitro-ui-renderer";

import { KeyboardInset } from "./KeyboardInset.tsx";
import { useSafeArea } from "./safeArea.ts";

type Blocks = { block: { readonly node: ReactNode; readonly gap: number; readonly inset: number } };

const renderers: ListRenderers<Blocks> = {
  block: ({ item }) => (
    <View
      layout={{
        gap: item.data.gap,
        paddingLeft: item.data.inset,
        paddingRight: item.data.inset,
      }}
    >
      {item.data.node}
      {/* The gap is between two views, so a block that renders nothing takes no space. */}
      <View layout={{ height: 0 }} />
    </View>
  ),
};

/** Children, with fragments opened up so each block inside one gets its own cell and gap. */
function flattenFragments(children: ReactNode, prefix = ""): ReactNode[] {
  return Children.toArray(children).flatMap((child) =>
    isValidElement<{ readonly children?: ReactNode }>(child) && child.type === Fragment
      ? flattenFragments(child.props.children, `${prefix}${String(child.key)}/`)
      : isValidElement(child) && prefix !== ""
        ? [cloneElement(child, { key: `${prefix}${String(child.key)}` })]
        : [child],
  );
}

function createScrollPageDataSource() {
  return new ListDataSource<Blocks>({
    isContentEqualByType: { block: (left, right) => left.data.node === right.data.node },
  });
}

/**
 * A vertically scrolling page whose children are stacked with `gap`. Alpha.17's layout measures
 * a ScrollView's content against the screen's height, so anything longer overflows a screen-tall
 * scroll range; List measures each child as its own cell, unbounded, so the page scrolls to its end.
 * It also keeps its content scrollable above the keyboard, so form pages need no keyboard code.
 */
export function ScrollPage(props: {
  readonly children: ReactNode;
  readonly gap?: number;
  readonly paddingTop?: number;
  readonly paddingBottom?: number;
  readonly paddingHorizontal?: number;
  readonly background?: string;
  /** Pads the sides for the safe area (UIKit insets top and bottom); off when the caller already insets. */
  readonly safeArea?: boolean;
  readonly refreshControl?: RefreshControl;
  /**
   * Render blocks only as they scroll into view: for a long list of blocks, and for pages with
   * text fields, since a List is the only scroller KeyboardInset lifts above the keyboard.
   */
  readonly lazy?: boolean;
  /** Scrolls a `lazy` page to the child with this key, once for each new object. */
  readonly scrollTo?: { readonly key: string } | null;
  /**
   * Makes the page a chat: it opens at its end and follows new blocks while resting there. This is
   * the message box below it, which rides the keyboard.
   */
  readonly footer?: ReactNode;
}) {
  const safeInsets = useSafeArea("left", "right");
  const insets = props.safeArea === false ? { left: 0, right: 0 } : safeInsets;
  // A ScrollView renders the whole page in the screen's own commit. A List renders each block
  // later, one synchronous bind at a time, which holds the push until the blocks are drawn.
  const isChat = props.footer !== undefined;
  const eager = props.refreshControl === undefined && props.lazy !== true && !isChat;
  const [rows, setRows] = useState<ListDataSource<Blocks> | null>(() =>
    eager ? null : createScrollPageDataSource(),
  );
  if (!eager && rows === null) {
    setRows(createScrollPageDataSource());
  }
  const { scrollTo = null } = props;
  const [reached, setReached] = useState(scrollTo);
  // The list holds an anchored row in place, which would fight the keyboard, so let go of it.
  useEffect(() => {
    if (scrollTo === reached) return;
    const timer = setTimeout(() => setReached(scrollTo), 400);
    return () => clearTimeout(timer);
  }, [scrollTo, reached]);
  const gap = props.gap ?? 0;
  const inset = props.paddingHorizontal ?? 0;

  // The native List owns its rows outside React, so each render hands it the current children.
  useEffect(() => {
    if (eager || rows === null) return;
    const blocks = flattenFragments(props.children);
    rows.replaceData(
      blocks.map((node, index) => ({
        type: "block",
        key: isValidElement(node) && node.key !== null ? String(node.key) : String(index),
        data: { node, gap: index === blocks.length - 1 ? 0 : gap, inset },
      })),
    );
  });

  if (eager || rows === null) {
    return (
      <KeyboardInset layout={{ flex: 1 }}>
        <ScrollView
          layout={{ flex: 1 }}
          {...(props.background === undefined ? {} : { style: { background: props.background } })}
        >
          <ScrollViewContent
            layout={{
              gap,
              paddingTop: props.paddingTop ?? 0,
              paddingBottom: props.paddingBottom ?? 0,
              paddingLeft: insets.left + inset,
              paddingRight: insets.right + inset,
            }}
          >
            {props.children}
          </ScrollViewContent>
        </ScrollView>
        <View layout={{ height: 0 }} />
      </KeyboardInset>
    );
  }

  return (
    <KeyboardInset anchorsToEnd={isChat} layout={{ flex: 1 }}>
      <List
        dataSource={rows}
        renderers={renderers}
        estimatedItemSize={80}
        contentPadding={{
          left: insets.left,
          right: insets.right,
          top: props.paddingTop ?? 0,
          bottom: props.paddingBottom ?? 0,
        }}
        layout={{ flex: 1 }}
        {...(scrollTo === null || scrollTo === reached
          ? {}
          : // Children.toArray prefixes the keys it is given.
            { anchorItem: { type: "block" as const, key: `.$${scrollTo.key}` } })}
        {...(props.refreshControl === undefined ? {} : { refreshControl: props.refreshControl })}
        {...(props.background === undefined ? {} : { style: { background: props.background } })}
      />
      {/* KeyboardInset expects its riding composer to float over the list; normal flow would double-count its height as inset. */}
      {isChat ? (
        <View layout={{ position: "absolute", left: 0, right: 0, bottom: 0 }}>{props.footer}</View>
      ) : (
        <View layout={{ height: 0 }} />
      )}
    </KeyboardInset>
  );
}
