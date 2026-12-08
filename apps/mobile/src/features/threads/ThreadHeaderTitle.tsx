import { use } from "react";
import { useGT } from "gt-react-native";
import { Pressable, StyleSheet, useWindowDimensions, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { HeaderItemsWidthContext } from "../../native/header-items-width";
import { useWorkspaceSettledContentWidth } from "../layout/workspace-content-width";

// The header's item estimate leaves out UIKit's gap between the title and each bar item group and
// the glass padding around the trailing usage ring, so a long title ran under the ring.
const TITLE_BAR_GAPS = 34;

export function threadHeaderTitleMaxWidth(contentWidth: number, headerItemsWidth: number) {
  return Math.max(110, contentWidth - headerItemsWidth - TITLE_BAR_GAPS);
}

interface ThreadHeaderTitleProps {
  readonly title: string;
  /** Transient status or link origin — takes precedence over project/branch when present. */
  readonly statusSubtitle?: string | null;
  /** Tints the status, as upstream does while cached messages sync. */
  readonly statusAccent?: boolean;
  /** When set (e.g. new chat draft), shown in the subheader instead of project/branch. */
  readonly environmentLabel?: string | null;
  readonly projectTitle?: string | null;
  readonly branchName?: string | null;
  readonly isConnected?: boolean;
  readonly onPress?: () => void;
  readonly accessibilityHint?: string;
}

export function ThreadHeaderTitle(props: ThreadHeaderTitleProps) {
  const gt = useGT();
  const { width: windowWidth } = useWindowDimensions();
  const settledWidth = useWorkspaceSettledContentWidth();
  const headerItemsWidth = use(HeaderItemsWidthContext);
  // When rendered inside V5StackHeader on iOS, HeaderItemsWidthContext gives the width claimed by
  // leading/trailing buttons so the title centers cleanly without overflowing or clipping.
  const isCenteredNativeSlot = headerItemsWidth !== null;
  const maxWidth = isCenteredNativeSlot
    ? threadHeaderTitleMaxWidth(settledWidth ?? windowWidth, headerItemsWidth)
    : undefined;

  const statusText = props.statusSubtitle?.trim() || null;
  const environmentText = props.environmentLabel?.trim() || null;
  const projectText = props.projectTitle?.trim() || null;
  const branchText = props.branchName?.trim() || null;
  const hasMetadata =
    statusText !== null || environmentText !== null || projectText !== null || branchText !== null;
  const accessibilityLabel =
    environmentText !== null
      ? props.isConnected
        ? gt`Choose environment, ${{ label: environmentText }}, Connected`
        : gt`Choose environment, ${{ label: environmentText }}, Offline`
      : `${props.title}, ${props.isConnected ? gt`Connected` : gt`Offline`}`;

  const content = (
    <View
      style={[
        styles.container,
        isCenteredNativeSlot ? styles.centered : styles.leading,
        maxWidth !== undefined ? { maxWidth } : null,
      ]}
    >
      <Text
        numberOfLines={1}
        ellipsizeMode="tail"
        // A long title shrinks a little before it truncates.
        adjustsFontSizeToFit
        minimumFontScale={0.8}
        className="font-t3-medium text-header-foreground"
        style={[styles.title, isCenteredNativeSlot ? styles.centeredText : null]}
      >
        {props.title}
      </Text>
      {hasMetadata ? (
        <View
          style={[
            styles.subtitleRow,
            isCenteredNativeSlot ? styles.centeredRow : styles.leadingRow,
          ]}
        >
          {props.isConnected ? (
            <View className="size-1.5 shrink-0 rounded-full bg-adaptive-emerald-600-400" />
          ) : environmentText !== null ? (
            <View className="size-1.5 shrink-0 rounded-full bg-danger-foreground" />
          ) : null}
          {statusText !== null ? (
            <Text
              numberOfLines={1}
              ellipsizeMode="tail"
              className={props.statusAccent ? "text-primary-text" : "text-foreground-muted"}
              style={styles.subtitle}
            >
              {statusText}
            </Text>
          ) : environmentText !== null ? (
            <>
              <Text
                numberOfLines={1}
                ellipsizeMode="tail"
                className="shrink text-foreground-muted"
                style={styles.subtitle}
              >
                {environmentText}
              </Text>
              {props.onPress ? (
                <SymbolView
                  name="chevron.right"
                  size={9}
                  tintColorClassName="accent-icon-muted"
                  type="monochrome"
                />
              ) : null}
            </>
          ) : (
            <>
              {projectText !== null ? (
                <Text
                  numberOfLines={1}
                  ellipsizeMode="tail"
                  className="shrink text-foreground-muted"
                  style={styles.subtitle}
                >
                  {projectText}
                </Text>
              ) : null}
              {projectText !== null && branchText !== null ? (
                <Text className="text-foreground-tertiary" style={styles.separator}>
                  ·
                </Text>
              ) : null}
              {branchText !== null ? (
                <View style={styles.branchGroup}>
                  <SymbolView
                    name="arrow.branch"
                    size={10}
                    tintColorClassName="accent-icon-muted"
                    type="monochrome"
                  />
                  <Text
                    numberOfLines={1}
                    ellipsizeMode="middle"
                    className="shrink text-foreground-muted"
                    style={styles.subtitle}
                  >
                    {branchText}
                  </Text>
                </View>
              ) : null}
            </>
          )}
        </View>
      ) : null}
    </View>
  );

  if (!props.onPress) {
    return (
      <View accessible accessibilityLabel={accessibilityLabel}>
        {content}
      </View>
    );
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={props.accessibilityHint}
      onPress={props.onPress}
      hitSlop={4}
      style={({ pressed }) => [styles.pressable, pressed && styles.pressed]}
    >
      {content}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  pressable: {
    minWidth: 0,
    justifyContent: "center",
  },
  pressed: {
    opacity: 0.65,
  },
  container: {
    minWidth: 0,
    minHeight: 34,
    justifyContent: "center",
    gap: 1,
  },
  centered: {
    alignItems: "center",
  },
  leading: {
    alignItems: "flex-start",
  },
  title: {
    fontSize: 15,
    lineHeight: 19,
  },
  centeredText: {
    textAlign: "center",
  },
  subtitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    minWidth: 0,
    maxWidth: "100%",
  },
  centeredRow: {
    justifyContent: "center",
  },
  leadingRow: {
    justifyContent: "flex-start",
  },
  branchGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2.5,
    flexShrink: 1,
    minWidth: 0,
  },
  subtitle: {
    fontSize: 11.5,
    lineHeight: 14,
  },
  separator: {
    fontSize: 11.5,
    lineHeight: 14,
  },
});
