import type { ReactElement, ReactNode } from "react";
import {
  type AccessibilityProps,
  type LayoutChangeEvent,
  useWindowDimensions,
  View,
} from "react-native";

import { cn } from "../../lib/cn";
import { AppText } from "./AppText";
import { SymbolView } from "./AppSymbol";
import { Menu } from "./Menu";
import type { TreeBranchProps, TreeRowProps } from "./TreeRow.types";

const PAD_X = 16;
const PAD_Y = 12;
const DISCLOSURE_SIZE = 14;
/** The leading column, wide enough for a status dot's halo. */
const MARK = 16;
const MARK_GAP = 8;
const INDENT = 20;
const WIDE_LEVELS = 4;
/** Deeper levels step in less to keep text readable; the branch's corner still fits before the mark. */
const DEEP_INDENT = 14;
/** Connectors stop this far from the mark's center: a dot's radius plus a breathing gap. */
const MARK_CLEARANCE = 7;
const CORNER = 6;
/** Offsets a 1pt line so its center, not its edge, lands on the mark's center. */
const HALF_STROKE = 0.5;
const MARK_CENTER = MARK / 2 - HALF_STROKE;
const TITLE_CLASS = "font-t3-medium";
const ZERO_WIDTH_SPACE = String.fromCharCode(0x200b);

export const TREE_PAD_X = PAD_X;
export const TREE_PAD_Y = PAD_Y;
export const TREE_DISCLOSURE_SIZE = DISCLOSURE_SIZE;

/** Where row text starts, for content under a row that aligns with its title. */
export const TREE_TEXT_INSET = PAD_X + MARK + MARK_GAP;

const lineFill = (active: boolean) =>
  active ? "bg-adaptive-sky-500-a25-400-a25" : "bg-dot-separator";
const lineBorder = (active: boolean) =>
  active ? "border-adaptive-sky-500-a25-400-a25" : "border-dot-separator";

const indentOf = (level: number) =>
  PAD_X + Math.min(level, WIDE_LEVELS) * INDENT + Math.max(level - WIDE_LEVELS, 0) * DEEP_INDENT;

/** `children` is the row's own pressable, which the menu adds its long press to. */
export function TreeRowMenu(props: {
  readonly title: string;
  readonly actions: NonNullable<TreeRowProps["menuActions"]>;
  readonly resetKey?: string;
  readonly accessibility?: AccessibilityProps;
  readonly children: ReactElement;
}) {
  return (
    <Menu
      {...props.accessibility}
      shouldOpenOnLongPress
      title={props.title}
      resetKey={props.resetKey}
      actions={props.actions.map((action) => ({
        id: action.id,
        title: action.label,
        image: action.image,
        ...(action.destructive ? { attributes: { destructive: true } } : {}),
      }))}
      onPressAction={({ nativeEvent }) => {
        props.actions.find((action) => action.id === nativeEvent.event)?.onPress();
      }}
    >
      {props.children}
    </Menu>
  );
}

/**
 * The mark sits in a box one title line tall, sized by an invisible line of title text, so it
 * stays centered on the first line at any text size. Connectors are placed against that box.
 */
function TreeRowLeading(
  props: Pick<TreeRowProps, "leading" | "branch" | "stem"> & { readonly step: number },
) {
  const { branch, stem, step } = props;
  return (
    <View style={{ width: MARK, marginBottom: -PAD_Y }}>
      <View>
        <AppText
          textRole="footnote"
          className={TITLE_CLASS}
          accessibilityElementsHidden
          importantForAccessibility="no"
        >
          {ZERO_WIDTH_SPACE}
        </AppText>
        <View className="absolute inset-0 items-center justify-center">{props.leading}</View>
        {branch ? (
          <View
            pointerEvents="none"
            className={cn("absolute", lineBorder(branch.active))}
            style={{
              left: MARK_CENTER - step,
              width: step + MARK / 2 - MARK_CLEARANCE - MARK_CENTER,
              bottom: "50%",
              transform: [{ translateY: HALF_STROKE }],
              borderLeftWidth: 1,
              borderBottomWidth: 1,
              borderBottomLeftRadius: CORNER,
              // A later sibling's trunk already covers the straight run down from the row top.
              ...(branch.last ? { top: -PAD_Y - HALF_STROKE } : { height: CORNER }),
            }}
          />
        ) : null}
        {stem ? (
          <View
            pointerEvents="none"
            className="absolute bottom-0"
            style={{ left: MARK_CENTER, width: 1, top: "50%", paddingTop: MARK_CLEARANCE }}
          >
            <View className={cn("flex-1", lineFill(stem.active))} />
          </View>
        ) : null}
      </View>
      {stem ? (
        <View
          pointerEvents="none"
          className={cn("flex-1", lineFill(stem.active))}
          style={{ marginLeft: MARK_CENTER, width: 1 }}
        />
      ) : null}
    </View>
  );
}

/** Centers its controls on the title and meta band; the negative margin keeps a 44pt control from growing it. */
export function TreeRowControls(props: { readonly children: ReactNode }) {
  return (
    <View className="flex-row items-center self-stretch" style={{ marginVertical: -PAD_Y }}>
      {props.children}
    </View>
  );
}

export function TreeRowDisclosure(props: Pick<TreeRowProps, "disclosure">) {
  return (
    <SymbolView
      name={props.disclosure ?? "chevron.right"}
      size={DISCLOSURE_SIZE}
      tintColorClassName="accent-chevron"
      type="monochrome"
      weight="semibold"
    />
  );
}

export function TreeRowBody(
  props: TreeRowProps & {
    readonly controls: ReactNode;
    readonly onHeaderBandLayout?: ((event: LayoutChangeEvent) => void) | undefined;
  },
) {
  const { fontScale } = useWindowDimensions();
  const level = props.level;
  return (
    <View
      className="flex-row"
      style={{
        paddingVertical: PAD_Y,
        paddingRight: PAD_X,
        paddingLeft: indentOf(level),
      }}
    >
      {props.trunkLines?.map((line) => (
        <View
          key={line.level}
          pointerEvents="none"
          className={cn("absolute top-0 bottom-0", lineFill(line.active))}
          style={{ left: indentOf(line.level - 1) + MARK_CENTER, width: 1 }}
        />
      ))}
      <TreeRowLeading
        leading={props.leading}
        step={indentOf(level) - indentOf(level - 1)}
        branch={level > 0 ? props.branch : null}
        stem={props.stem}
      />
      <View className="min-w-0 flex-1" style={{ marginLeft: MARK_GAP }}>
        <View className="flex-row items-start gap-2" onLayout={props.onHeaderBandLayout}>
          <View className="min-w-0 flex-1 gap-0.5">
            <AppText textRole="footnote" className={TITLE_CLASS}>
              {props.title}
            </AppText>
            {props.meta ? (
              <View
                className={cn(
                  "min-w-0 flex-row items-center gap-x-1.5",
                  fontScale >= 1.5 && "flex-wrap",
                )}
              >
                {props.meta}
              </View>
            ) : null}
          </View>
          {props.controls}
        </View>
        {props.footer ? <View className="mt-1">{props.footer}</View> : null}
      </View>
    </View>
  );
}

/** Holds one child subtree, and carries the parent's trunk past it to later siblings. */
export function TreeBranch(props: TreeBranchProps) {
  return (
    <View>
      {props.children}
      {props.continues ? (
        <View
          pointerEvents="none"
          className={cn("absolute top-0 bottom-0", lineFill(props.active))}
          style={{ left: indentOf(props.level - 1) + MARK_CENTER, width: 1 }}
        />
      ) : null}
    </View>
  );
}
