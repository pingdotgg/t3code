import { msg } from "gt-i18n";
import type { ReactNode } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../i18n/messages.ts";
import { ContextMenu } from "./ContextMenu.tsx";
import { Icon } from "./Icon.tsx";
import { Pressable } from "./Pressable.tsx";
import { type Theme, useTheme } from "./theme.ts";

const PAD_X = 16;
const PAD_Y = 12;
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
const STROKE = 1;
const TITLE_LINE = 19;
/** Where a 1pt line sits so its center, not its edge, lands on the mark's center. */
const LINE_X = MARK / 2 - STROKE / 2;
const LINE_BOTTOM = PAD_Y + TITLE_LINE / 2 + STROKE / 2;
const STOP_HIT = 44;

/** Where row text starts, for content under a row that aligns with its title. */
export const TREE_TEXT_INSET = PAD_X + MARK + MARK_GAP;

export interface TreeRowStop {
  readonly accessibilityTitle: string;
  readonly disabled: boolean;
  readonly onPress: () => void;
}

export interface TreeRowProps {
  /** Depth in the tree. Each level indents one step; steps past the fourth are narrower. */
  readonly level: number;
  /** Centered on the title's first line, such as a status dot. */
  readonly leading: ReactNode;
  readonly title: string;
  /** The second line: short segments such as status, elapsed time and model. */
  readonly meta?: ReactNode;
  /** Below the title and meta lines, outside the band the controls center on. */
  readonly footer?: ReactNode;
  /** Joins the parent row's connector. `last` is the parent's last child. */
  readonly branch?: { readonly last: boolean; readonly active: boolean } | null;
  /** The row has children: a stem runs from its leading mark to its bottom edge. */
  readonly stem?: { readonly active: boolean } | null;
  /** Without it the row does not open and shows no disclosure. */
  readonly onPress?: (() => void) | undefined;
  readonly disclosure?: string;
  readonly stop?: TreeRowStop | null;
  /** Offered by a long press on a row that opens and has no Stop. */
  readonly onDelete?: { readonly label: string; readonly onPress: () => void } | null;
}

const indentOf = (level: number) =>
  PAD_X + Math.min(level, WIDE_LEVELS) * INDENT + Math.max(level - WIDE_LEVELS, 0) * DEEP_INDENT;

const lineColor = (theme: Theme, active: boolean) =>
  active ? theme.workingHalo : theme.dotSeparator;

const FILL = { flex: 1 } as const;
const CARD_LAYOUT = { overflow: "hidden" } as const;
const BAND_LAYOUT = { flexDirection: "row", alignItems: "center", gap: 8 } as const;
const CONTROLS_LAYOUT = { flexDirection: "row", alignItems: "center" } as const;
const LEAD_LAYOUT = { flexDirection: "row", alignItems: "flex-start", gap: MARK_GAP } as const;
const MARK_LAYOUT = {
  width: MARK,
  height: TITLE_LINE,
  alignItems: "center",
  justifyContent: "center",
} as const;
const TEXT_LAYOUT = { flex: 1, gap: 2 } as const;
const META_LAYOUT = { flexDirection: "row", alignItems: "center", gap: 6 } as const;
const FOOTER_LAYOUT = { marginTop: 4, paddingLeft: MARK + MARK_GAP } as const;
const DISCLOSURE_HIT_LAYOUT = { alignSelf: "stretch", justifyContent: "center" } as const;
// The negative margin keeps the 44pt hit box from growing the title and meta band.
const STOP_HIT_LAYOUT = {
  width: STOP_HIT,
  height: STOP_HIT,
  marginTop: -PAD_Y,
  marginBottom: -PAD_Y,
  alignItems: "center",
  justifyContent: "center",
} as const;
const STOP_CIRCLE_LAYOUT = {
  width: 28,
  height: 28,
  alignItems: "center",
  justifyContent: "center",
} as const;
// Only the left edge, bottom edge and the corner between them show through the clipping parent.
const ELBOW_LAYOUT = {
  position: "absolute",
  left: 0,
  bottom: 0,
  top: -(CORNER + 2),
  right: -(CORNER + 2),
  borderWidth: STROKE,
} as const;

/**
 * apps/mobile's TreeRow: a row of a connected tree. Stop is a sibling of the row's press target,
 * so a touch on it never opens the row.
 */
export function TreeRow(props: TreeRowProps) {
  const theme = useTheme();
  const m = useMessages();
  const { level, onPress, stop, branch, stem, onDelete } = props;
  const indent = indentOf(level);
  const step = indent - indentOf(level - 1);
  const lead = (
    <View layout={LEAD_LAYOUT}>
      <View layout={MARK_LAYOUT}>{props.leading}</View>
      <View layout={TEXT_LAYOUT}>
        <Text fontSize={14} fontWeight="medium" lineHeight={TITLE_LINE} color={theme.foreground}>
          {props.title}
        </Text>
        {props.meta == null ? null : <View layout={META_LAYOUT}>{props.meta}</View>}
      </View>
    </View>
  );
  const disclosure =
    onPress === undefined ? null : (
      <Icon name={props.disclosure ?? "chevron.right"} size={14} color={theme.chevron} />
    );
  const footer = props.footer == null ? null : <View layout={FOOTER_LAYOUT}>{props.footer}</View>;
  const padding = {
    paddingLeft: indent,
    paddingRight: PAD_X,
    paddingTop: PAD_Y,
    paddingBottom: PAD_Y,
  };
  const body =
    stop == null ? (
      <View layout={padding}>
        <View layout={BAND_LAYOUT}>
          <View layout={FILL}>{lead}</View>
          {disclosure}
        </View>
        {footer}
      </View>
    ) : (
      <View layout={padding}>
        <View layout={BAND_LAYOUT}>
          {onPress === undefined ? (
            <View layout={FILL}>{lead}</View>
          ) : (
            <Pressable onPress={onPress} layout={FILL}>
              {lead}
            </Pressable>
          )}
          <View layout={CONTROLS_LAYOUT}>
            <Pressable
              onPress={() => {
                if (!stop.disabled) stop.onPress();
              }}
              accessibilityTitle={stop.accessibilityTitle}
              layout={STOP_HIT_LAYOUT}
            >
              <View
                layout={STOP_CIRCLE_LAYOUT}
                style={{
                  background: stop.disabled ? theme.subtleStrong : theme.dangerBackground,
                  cornerRadius: 14,
                }}
              >
                <Icon
                  name="stop.fill"
                  size={12}
                  color={stop.disabled ? theme.iconSubtle : theme.danger}
                />
              </View>
            </Pressable>
            {onPress === undefined ? null : (
              <Pressable
                onPress={onPress}
                accessibilityTitle={
                  props.disclosure === "chevron.up"
                    ? m(msg`Close ${{ title: props.title }}`)
                    : m(msg`Open ${{ title: props.title }}`)
                }
                layout={DISCLOSURE_HIT_LAYOUT}
              >
                {disclosure}
              </Pressable>
            )}
          </View>
        </View>
        {footer === null || onPress === undefined ? (
          footer
        ) : (
          <Pressable onPress={onPress}>{footer}</Pressable>
        )}
      </View>
    );
  return (
    <View>
      {level > 0 && branch ? (
        <View
          layout={{
            position: "absolute",
            overflow: "hidden",
            left: indent + LINE_X - step,
            width: step - LINE_X + MARK / 2 - MARK_CLEARANCE,
            // A later sibling's trunk already covers the straight run down from the row top.
            top: branch.last ? 0 : LINE_BOTTOM - CORNER,
            height: branch.last ? LINE_BOTTOM : CORNER,
          }}
        >
          <View
            layout={ELBOW_LAYOUT}
            style={{ borderColor: lineColor(theme, branch.active), cornerRadius: CORNER }}
          />
        </View>
      ) : null}
      {stem ? (
        <View
          layout={{
            position: "absolute",
            left: indent + LINE_X,
            width: STROKE,
            top: PAD_Y + TITLE_LINE / 2 + MARK_CLEARANCE,
            bottom: 0,
          }}
          style={{ background: lineColor(theme, stem.active) }}
        />
      ) : null}
      {stop == null && onPress !== undefined ? (
        onDelete == null ? (
          <Pressable onPress={onPress}>{body}</Pressable>
        ) : (
          <ContextMenu
            items={[
              { id: "delete", title: onDelete.label, systemImage: "trash", destructive: true },
            ]}
            onSelect={(id) => {
              if (id === "delete") onDelete.onPress();
            }}
          >
            <Pressable onPress={onPress}>{body}</Pressable>
          </ContextMenu>
        )
      ) : (
        body
      )}
    </View>
  );
}

/** apps/mobile's ListSection body: the grouped card a tree's rows sit in. */
export function TreeCard(props: {
  readonly children: ReactNode;
  /** The card runs on from the list cell above, or into the one below, so that edge is square. */
  readonly joinsAbove?: boolean;
  readonly joinsBelow?: boolean;
}) {
  const theme = useTheme();
  const joinsAbove = props.joinsAbove === true;
  const joinsBelow = props.joinsBelow === true;
  return (
    <View
      layout={CARD_LAYOUT}
      style={{
        background: theme.groupedCard,
        cornerRadius: joinsAbove && joinsBelow ? 0 : 24,
        ...(joinsAbove || joinsBelow
          ? {
              maskedCorners: [
                ...(joinsAbove ? [] : (["topLeft", "topRight"] as const)),
                ...(joinsBelow ? [] : (["bottomLeft", "bottomRight"] as const)),
              ],
            }
          : {}),
      }}
    >
      {props.children}
    </View>
  );
}

/** Holds one child subtree, and carries the parent's trunk past it to later siblings. */
export function TreeBranch(props: {
  /** The level of the child row this branch holds. */
  readonly level: number;
  /** The child has later siblings, so the parent's trunk runs past this subtree. */
  readonly continues: boolean;
  /** The trunk leads to an active later sibling. */
  readonly active: boolean;
  readonly children: ReactNode;
}) {
  const theme = useTheme();
  return (
    <View>
      {props.continues ? (
        <View
          layout={{
            position: "absolute",
            top: 0,
            bottom: 0,
            left: indentOf(props.level - 1) + LINE_X,
            width: STROKE,
          }}
          style={{ background: lineColor(theme, props.active) }}
        />
      ) : null}
      {props.children}
    </View>
  );
}
