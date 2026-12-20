import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import { T, useGT } from "gt-react-native";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import type { ComponentType } from "react";
import { useLayoutEffect, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  Text as NativeText,
  useWindowDimensions,
  View,
} from "react-native";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { WebView } from "react-native-webview";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppText as Text } from "../../components/ui/AppText";
import { LoadingStrip } from "../../components/ui/LoadingStrip";
import { useNativeColumnLayoutMetrics } from "../../native/native-layout-metrics";
import {
  type NativeReviewDiffViewProps,
  resolveNativeReviewDiffView,
} from "../diffs/nativeReviewDiffSurface";
import { createNativeReviewDiffTheme } from "../review/nativeReviewDiffAdapter";
import { renderVisibleWhitespace } from "../review/reviewDiffRendering";
import type { HighlightedToken } from "../../lib/highlights";
import { cn } from "../../lib/cn";
import type { ResolvedMobileCodeSurface } from "../../lib/appearancePreferences";
import { useAppearanceCodeSurface } from "../settings/appearance/useAppearanceCodeSurface";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import {
  buildNativeSourceTokens,
  NATIVE_SOURCE_CONTENT_WIDTH,
  nativeSourceRowId,
} from "./nativeSourceFileAdapter";
import { SourceText } from "@t3tools/mobile-source-text";

import {
  boundedSelectableSourceTokens,
  prepareSourceFileDocument,
  selectableSourceHtml,
} from "./source-file-document";
import { sourceHighlightAtom } from "./sourceHighlightingState";

const NATIVE_SELECTION_MAX_CHARS = 1024 * 1024;

interface SourceFileSurfaceProps {
  readonly contents: string;
  readonly path: string;
  readonly embedded?: boolean;
  readonly initialLine?: number | null;
  readonly headerInsetTop?: number;
  readonly selectable?: boolean;
  readonly selectedRowIds?: ReadonlyArray<string>;
  readonly onPressLine?: (input: {
    readonly rowId: string;
    readonly gesture: "tap" | "longPress";
  }) => void;
  readonly onRefresh?: () => Promise<void> | void;
  /**
   * Takes over copying a selection made in the web selection surface, so the owner can check the
   * clipboard took it. Without it the page writes the selection to the clipboard itself.
   */
  readonly onCopySelection?: (text: string) => void;
}

type SourceHighlightStatus = "highlighting" | "ready" | "error";

const HighlightedSourceLine = function HighlightedSourceLine(props: {
  readonly codeSurface: ResolvedMobileCodeSurface;
  readonly index: number;
  readonly line: string;
  readonly tokens: ReadonlyArray<HighlightedToken> | null;
  readonly highlighted: boolean;
  readonly wordBreak: boolean;
  readonly onPress?: () => void;
  readonly onLongPress?: () => void;
}) {
  const gt = useGT();
  const selectable = props.onPress === undefined && props.onLongPress === undefined;
  const row = (
    <View
      className={cn("flex-row", props.highlighted && "bg-primary/10")}
      style={{ minHeight: props.codeSurface.rowHeight }}
    >
      <NativeText
        className="select-none pr-3 text-right font-mono text-foreground-tertiary"
        style={{
          width: props.codeSurface.gutterWidth,
          fontSize: props.codeSurface.lineNumberFontSize,
          lineHeight: props.codeSurface.rowHeight,
        }}
      >
        {props.index + 1}
      </NativeText>
      <NativeText
        selectable={selectable}
        selectionColorClassName={Platform.OS === "android" ? "accent-focus/32" : undefined}
        numberOfLines={props.wordBreak ? undefined : 1}
        className="flex-1 font-mono font-normal text-foreground"
        style={{
          fontSize: props.codeSurface.fontSize,
          lineHeight: props.codeSurface.rowHeight,
          minWidth: props.wordBreak ? undefined : 320,
        }}
      >
        {props.tokens && props.tokens.length > 0
          ? (() => {
              let offset = 0;
              return props.tokens.map((token) => {
                const start = offset;
                offset += token.content.length;

                const fontWeight =
                  token.fontStyle !== null && (token.fontStyle & 2) === 2
                    ? ("700" as const)
                    : ("400" as const);
                const fontStyle =
                  token.fontStyle !== null && (token.fontStyle & 1) === 1
                    ? ("italic" as const)
                    : ("normal" as const);

                return (
                  <NativeText
                    key={`${start}:${token.content.length}:${token.color ?? ""}`}
                    selectable={selectable}
                    selectionColorClassName={
                      Platform.OS === "android" ? "accent-focus/32" : undefined
                    }
                    style={{
                      color: token.color ?? undefined,
                      fontWeight,
                      fontStyle,
                    }}
                  >
                    {token.content.length > 0 ? renderVisibleWhitespace(token.content) : " "}
                  </NativeText>
                );
              });
            })()
          : renderVisibleWhitespace(props.line || " ")}
      </NativeText>
    </View>
  );
  const onPress = props.onPress;
  const onLongPress = props.onLongPress;
  return onPress || onLongPress ? (
    <Pressable
      onPress={onPress}
      onLongPress={onLongPress}
      accessibilityActions={[
        ...(onPress ? [{ name: "activate", label: gt`Select line` }] : []),
        ...(onLongPress ? [{ name: "longpress", label: gt`Select line range` }] : []),
      ]}
      onAccessibilityAction={(event) => {
        if (event.nativeEvent.actionName === "activate") onPress?.();
        if (event.nativeEvent.actionName === "longpress") onLongPress?.();
      }}
    >
      {row}
    </Pressable>
  ) : (
    row
  );
};

function useSourceFileModel(props: SourceFileSurfaceProps) {
  const { themeAppearance: theme } = useAppearancePreferences();
  const document = prepareSourceFileDocument(props.contents);
  const { contents: normalizedContents, lines, rowsJson } = document;
  const targetIndex =
    props.initialLine !== null && props.initialLine !== undefined && props.initialLine > 0
      ? Math.min(Math.floor(props.initialLine) - 1, Math.max(0, lines.length - 1))
      : null;
  const highlightAtom = sourceHighlightAtom({
    path: props.path,
    contents: normalizedContents,
    theme,
  });
  const highlightResult = useAtomValue(highlightAtom);
  const tokens = AsyncResult.isSuccess(highlightResult) ? highlightResult.value : null;
  const status: SourceHighlightStatus = AsyncResult.isFailure(highlightResult)
    ? "error"
    : AsyncResult.isSuccess(highlightResult)
      ? "ready"
      : "highlighting";

  return { normalizedContents, lines, rowsJson, status, targetIndex, theme, tokens };
}

function SourceHighlightStatusView(props: { readonly status: SourceHighlightStatus }) {
  if (props.status === "highlighting") {
    return <LoadingStrip />;
  }
  if (props.status === "error") {
    return (
      <View className="border-b border-border bg-card px-4 py-2">
        <Text className="text-2xs font-t3-medium uppercase text-foreground-muted">
          <T>Plain text</T>
        </Text>
      </View>
    );
  }
  return null;
}

function useSourceFileRefresh(onRefresh: SourceFileSurfaceProps["onRefresh"]) {
  const [isPullRefreshing, setIsPullRefreshing] = useState(false);
  const handlePullToRefresh = async () => {
    if (!onRefresh) {
      return;
    }
    setIsPullRefreshing(true);
    // RefreshControl only needs the spinner cleared; the caller surfaces its own errors.
    await settlePromise(async () => onRefresh());
    setIsPullRefreshing(false);
  };
  return { isPullRefreshing, handlePullToRefresh };
}

function NativeSourceFileSurface(
  props: SourceFileSurfaceProps & {
    readonly NativeView: ComponentType<NativeReviewDiffViewProps>;
  },
) {
  const { NativeView, onPressLine, onRefresh, selectedRowIds } = props;
  const insets = useSafeAreaInsets();
  const columnMetrics = useNativeColumnLayoutMetrics();
  const safeArea = columnMetrics?.safeArea ?? insets;
  const { codeSurface, codeWordBreak, nativeSourceStyle } = useAppearanceCodeSurface();
  const { themeAppearance, themeId } = useAppearancePreferences();
  const appTheme = useUniwindTheme();
  const { width: viewportWidth } = useWindowDimensions();
  const { rowsJson, status, targetIndex, tokens } = useSourceFileModel(props);
  const { isPullRefreshing, handlePullToRefresh } = useSourceFileRefresh(onRefresh);
  const tokensJson = JSON.stringify(buildNativeSourceTokens(tokens));
  const hasSelection = (selectedRowIds?.length ?? 0) > 0;
  const selectedRowIdsJson = JSON.stringify(
    hasSelection ? selectedRowIds : targetIndex === null ? [] : [nativeSourceRowId(targetIndex)],
  );
  const themeJson = JSON.stringify(createNativeReviewDiffTheme(themeAppearance, themeId, appTheme));
  const styleJson = JSON.stringify(nativeSourceStyle);
  const contentWidth = codeWordBreak
    ? Math.max(240, viewportWidth - codeSurface.gutterWidth - 24)
    : NATIVE_SOURCE_CONTENT_WIDTH;

  return (
    <View className="relative flex-1 bg-sheet">
      <SourceHighlightStatusView status={status} />
      <NativeView
        collapsable={false}
        testID="source-native-code-view"
        style={{ flex: 1 }}
        appearanceScheme={themeAppearance}
        contentResetKey={props.path}
        contentWidth={contentWidth}
        contentInsetTop={props.embedded ? 0 : (props.headerInsetTop ?? safeArea.top)}
        contentInsetBottom={props.embedded ? 0 : safeArea.bottom + (hasSelection ? 128 : 8)}
        initialRowIndex={targetIndex ?? -1}
        rowHeight={nativeSourceStyle.rowHeight ?? codeSurface.rowHeight}
        rowsJson={rowsJson}
        selectedRowIdsJson={selectedRowIdsJson}
        styleJson={styleJson}
        themeJson={themeJson}
        tokensJson={tokensJson}
        onPressLine={({ nativeEvent }) => {
          if (nativeEvent.rowId && nativeEvent.gesture) {
            onPressLine?.({ rowId: nativeEvent.rowId, gesture: nativeEvent.gesture });
          }
        }}
        {...(onRefresh
          ? {
              refreshing: isPullRefreshing,
              onPullToRefresh: () => void handlePullToRefresh(),
            }
          : {})}
      />
    </View>
  );
}

function JavaScriptSourceFileSurface(props: SourceFileSurfaceProps) {
  const usesAutomaticInsets = Platform.OS === "ios" && !props.embedded;
  const insets = useSafeAreaInsets();
  const appTheme = useUniwindTheme();
  const foreground = appTheme["--color-foreground"];
  const { codeSurface, codeWordBreak, monoFontFamily } = useAppearanceCodeSurface();
  const { normalizedContents, lines, status, targetIndex, tokens } = useSourceFileModel(props);
  const selectableTokens = props.selectable ? boundedSelectableSourceTokens(tokens) : null;
  const listRef = useRef<LegendListRef>(null);
  const { isPullRefreshing, handlePullToRefresh } = useSourceFileRefresh(props.onRefresh);
  const refreshControl = props.onRefresh ? (
    <RefreshControl refreshing={isPullRefreshing} onRefresh={() => void handlePullToRefresh()} />
  ) : undefined;

  const usesLineList = !props.selectable;
  // One selectable native text lays out the whole file on the UI thread: Android stalls at any
  // size and iOS past the 1 MB preview, so those select in a web page instead.
  const usesWebSelection =
    props.selectable === true &&
    (Platform.OS === "android" || normalizedContents.length > NATIVE_SELECTION_MAX_CHARS);
  const usesTextSelection = props.selectable === true && !usesWebSelection;

  // Layout effect so a pending jump is cancelled in the commit that swaps the file.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the list to the target line and cancels a pending jump when the file changes
  useLayoutEffect(() => {
    if (targetIndex === null || !usesLineList) {
      return;
    }
    const frame = requestAnimationFrame(() => {
      void listRef.current?.scrollToIndex({
        index: targetIndex,
        animated: false,
        viewPosition: 0.3,
      });
    });
    return () => cancelAnimationFrame(frame);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Opening another file at the same line index, or leaving selection mode, scrolls the remounted list to it.
  }, [props.path, targetIndex, usesLineList]);

  const { onCopySelection, onPressLine, selectedRowIds } = props;
  const selectedRowIdSet = new Set(selectedRowIds ?? []);
  const hasSelection = selectedRowIdSet.size > 0;
  const renderLine = ({ item, index }: { item: string; index: number }) => {
    const rowId = nativeSourceRowId(index);
    return (
      <HighlightedSourceLine
        codeSurface={codeSurface}
        index={index}
        line={item}
        tokens={tokens?.[index] ?? null}
        highlighted={hasSelection ? selectedRowIdSet.has(rowId) : index === targetIndex}
        wordBreak={codeWordBreak}
        onPress={onPressLine ? () => onPressLine({ rowId, gesture: "tap" }) : undefined}
        onLongPress={onPressLine ? () => onPressLine({ rowId, gesture: "longPress" }) : undefined}
      />
    );
  };

  // One native text view permits document-wide selection; virtualized rows cannot.
  const selectableBlock = usesTextSelection ? (
    <SourceText
      selectable
      style={{
        color: foreground,
        fontFamily: monoFontFamily,
        fontSize: codeSurface.fontSize,
        lineHeight: codeSurface.rowHeight,
      }}
    >
      {selectableTokens
        ? lines.map(
            (
              line,
              index,
            ) => /* oxlint-disable react/no-array-index-key -- Source lines and highlight tokens are stateless positions within the loaded file. */ {
                const lineTokens = selectableTokens[index] ?? null;
                const body =
                  lineTokens && lineTokens.length > 0
                    ? lineTokens.map((token, tokenIndex) => (
                        <SourceText
                          key={`${index}:${tokenIndex}`}
                          style={{
                            color: token.color ?? foreground,
                            fontWeight:
                              token.fontStyle !== null && (token.fontStyle & 2) === 2
                                ? "700"
                                : "400",
                            fontStyle:
                              token.fontStyle !== null && (token.fontStyle & 1) === 1
                                ? "italic"
                                : "normal",
                          }}
                        >
                          {token.content}
                        </SourceText>
                      ))
                    : line;
                return (
                  <SourceText key={index}>
                    {body}
                    {index < lines.length - 1 ? "\n" : ""}
                  </SourceText>
                );
              } /* oxlint-enable react/no-array-index-key */,
          )
        : normalizedContents}
    </SourceText>
  ) : null;

  const webSelection = usesWebSelection ? (
    <WebView
      source={{
        html: selectableSourceHtml(normalizedContents, {
          foreground,
          selection: appTheme["--color-focus"],
          fontSize: codeSurface.fontSize,
          rowHeight: codeSurface.rowHeight,
          wordBreak: codeWordBreak,
        }),
      }}
      originWhitelist={["*"]}
      // Android pastes copied HTML as styled text with collapsed whitespace, so copy plain text.
      // Wrapped text reflows once the WebView reaches its final width, so scroll again then.
      injectedJavaScript={`addEventListener("copy",(event)=>{const text=getSelection().toString();${
        onCopySelection
          ? "window.ReactNativeWebView.postMessage(text);"
          : 'event.clipboardData.setData("text/plain",text);'
      }event.preventDefault();});${
        targetIndex === null
          ? ""
          : `const line=document.getElementById("L${targetIndex + 1}");const reveal=()=>line?.scrollIntoView({block:"center"});reveal();addEventListener("resize",reveal,{once:true});`
      }true;`}
      domStorageEnabled={false}
      cacheEnabled={false}
      setSupportMultipleWindows={false}
      // react-native-webview on iOS runs injectedJavaScript only when onMessage is set.
      onMessage={(event) => onCopySelection?.(event.nativeEvent.data)}
      // The WebView default is "never", which would start the text under the header on iOS.
      contentInsetAdjustmentBehavior={usesAutomaticInsets ? "automatic" : "never"}
      onShouldStartLoadWithRequest={(request) => request.url === "about:blank"}
      style={{ flex: 1, backgroundColor: "transparent" }}
    />
  ) : null;

  const list = (
    <LegendList
      ref={listRef}
      // An embedded viewer sits inside another screen's scroll surface.
      renderScrollComponent={props.embedded ? undefined : NativeScrollView}
      contentInsetAdjustmentBehavior={usesAutomaticInsets ? "automatic" : "never"}
      automaticallyAdjustsScrollIndicatorInsets={usesAutomaticInsets}
      refreshControl={refreshControl}
      data={lines}
      keyExtractor={(_line, index) => String(index)}
      extraData={{ tokens, targetIndex, codeSurface, codeWordBreak, selectedRowIds, onPressLine }}
      estimatedItemSize={codeSurface.rowHeight}
      getFixedItemSize={codeWordBreak ? undefined : () => codeSurface.rowHeight}
      drawDistance={codeSurface.rowHeight * 40}
      recycleItems
      contentContainerStyle={{
        minWidth: codeWordBreak ? undefined : "100%",
        paddingBottom:
          codeSurface.rowHeight +
          (hasSelection ? 128 + (usesAutomaticInsets ? 0 : insets.bottom) : 0),
        paddingTop: 8,
      }}
      renderItem={renderLine}
    />
  );

  const padded = (
    <ScrollView
      refreshControl={refreshControl}
      className="flex-1"
      contentInsetAdjustmentBehavior={usesAutomaticInsets ? "automatic" : "never"}
      automaticallyAdjustsScrollIndicatorInsets={usesAutomaticInsets}
      contentContainerStyle={{
        paddingBottom: codeSurface.rowHeight,
        paddingHorizontal: 12,
        paddingTop: 8,
      }}
    >
      {selectableBlock}
    </ScrollView>
  );

  return (
    <View className="relative flex-1 bg-sheet">
      {usesWebSelection ? null : <SourceHighlightStatusView status={status} />}
      {usesLineList ? (
        codeWordBreak ? (
          list
        ) : (
          <ScrollView horizontal bounces={false} className="flex-1">
            {list}
          </ScrollView>
        )
      ) : usesWebSelection ? (
        webSelection
      ) : codeWordBreak ? (
        padded
      ) : (
        <ScrollView horizontal bounces={false} className="flex-1">
          {padded}
        </ScrollView>
      )}
    </View>
  );
}

export function SourceFileSurface(props: SourceFileSurfaceProps) {
  const NativeView = resolveNativeReviewDiffView();
  const { codeWordBreak } = useAppearanceCodeSurface();
  const surface =
    NativeView && !codeWordBreak && !props.selectable ? (
      <NativeSourceFileSurface {...props} NativeView={NativeView} />
    ) : (
      <JavaScriptSourceFileSurface {...props} />
    );
  return surface;
}
