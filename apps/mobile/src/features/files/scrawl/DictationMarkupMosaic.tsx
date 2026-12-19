import { useAtomValue } from "@effect/atom-react";
import { fitImageAttachmentSize } from "@t3tools/client-runtime/image-attachment-size";
import { AsyncResult } from "effect/reactivity";
import { File } from "expo-file-system";
import { Image } from "expo-image";
import { useEffect, useRef, useState } from "react";
import { PixelRatio, Platform, StyleSheet, Text, View, type ViewInstance } from "react-native";
import Svg, { Path } from "react-native-svg";
import { captureRef } from "react-native-view-shot";

import { useControlTheme } from "../../../components/ui/useControlTheme";
import {
  MARKUP_STROKE_WEIGHT_WIDTHS,
  resolveMarkupBadgeForeground,
  resolveMarkupPreferences,
} from "../../../lib/markupPreferences";
import { mobilePreferencesAtom } from "../../../state/preferences";
import { releaseScrawlCapture } from "./ScrawlCanvas";
import {
  formatMarkupTimecode,
  layoutMarkBadges,
  resolveMosaicLayout,
  type DictationMarkupTile,
} from "./dictationMarkup";
import type { DictationMarkupMosaicJob } from "./dictationMarkupStore";

const DISPLAY_FALLBACK_MS = 3_000;
const TILE_HEADER_HEIGHT = 18;

function fitTileContentBox(
  screenWidth: number,
  screenHeight: number,
  tileWidth: number,
  tileHeight: number,
) {
  if (screenWidth <= 0 || screenHeight <= 0 || tileWidth <= 0 || tileHeight <= 0) {
    return { left: 0, top: 0, width: tileWidth, height: tileHeight };
  }
  const scale = Math.min(tileWidth / screenWidth, tileHeight / screenHeight);
  const width = screenWidth * scale;
  const height = screenHeight * scale;
  return {
    left: (tileWidth - width) / 2,
    top: (tileHeight - height) / 2,
    width,
    height,
  };
}

function mosaicSnapshotSize(width: number, height: number) {
  const density = PixelRatio.get();
  const fit = fitImageAttachmentSize({ width: width * density, height: height * density });
  if (!fit) return {};
  // View-shot accepts points on iOS but physical pixels on Android.
  return Platform.OS === "ios" ? { width: fit.width / density, height: fit.height / density } : fit;
}

function tileBadgeText(tile: DictationMarkupTile): string {
  return `#${tile.index} · ${formatMarkupTimecode(tile.startMs)}`;
}

async function captureMosaicView(
  view: ViewInstance,
  width: number,
  height: number,
  isCancelled: () => boolean,
): Promise<{ readonly uri: string; readonly sizeBytes: number } | null> {
  let path: string | null = null;
  try {
    path = await captureRef(view, {
      ...mosaicSnapshotSize(width, height),
      format: "jpg",
      quality: 0.84,
      result: "tmpfile",
    });
    if (isCancelled()) {
      releaseScrawlCapture(path);
      return null;
    }
    const uri = path.startsWith("/") ? `file://${path}` : path;
    const sizeBytes = Number(new File(uri).size);
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
      throw new Error("Empty mosaic capture");
    }
    return { uri, sizeBytes };
  } catch (error) {
    if (path) releaseScrawlCapture(path);
    throw error;
  }
}

export function DictationMarkupMosaic(props: { readonly job: DictationMarkupMosaicJob }) {
  const { job } = props;
  const preferences = useAtomValue(mobilePreferencesAtom);
  const { colors } = useControlTheme();
  const markupPrefs = resolveMarkupPreferences(
    AsyncResult.isSuccess(preferences) ? preferences.value : undefined,
    colors["--color-primary"],
  );
  const mosaicRef = useRef<ViewInstance>(null);
  const loadedIds = useRef(new Set<number>());
  const displayedIds = useRef(new Set<number>());
  const [loaded, setLoaded] = useState(false);
  const [ready, setReady] = useState(false);

  const firstScreen = job.tiles[0]?.screen;
  const aspectRatio =
    firstScreen && firstScreen.width > 0 && firstScreen.height > 0
      ? firstScreen.width / firstScreen.height
      : 9 / 19.5;
  const layout = resolveMosaicLayout(job.tiles.length, aspectRatio);
  const totalHeight = layout.height + layout.rows * TILE_HEADER_HEIGHT;

  const markTileLoaded = (index: number) => {
    loadedIds.current.add(index);
    if (loadedIds.current.size === job.tiles.length) setLoaded(true);
  };

  const markTileReady = (index: number) => {
    markTileLoaded(index);
    if (displayedIds.current.has(index)) return;
    displayedIds.current.add(index);
    if (displayedIds.current.size === job.tiles.length) setReady(true);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- captures the offscreen native mosaic view once all tile images finish rendering
  useEffect(() => {
    if (!ready) {
      const fallback = setTimeout(() => {
        if (loaded) setReady(true);
        else job.reject(new Error("Markup screenshot timed out"));
      }, DISPLAY_FALLBACK_MS);
      return () => clearTimeout(fallback);
    }
    let cancelled = false;
    const capture = async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      if (cancelled) return;
      const view = mosaicRef.current;
      if (!view) {
        job.reject(new Error("Mosaic view unavailable"));
        return;
      }
      await captureMosaicView(view, layout.width, totalHeight, () => cancelled).then(
        (result) => {
          if (result && !cancelled) job.resolve(result);
        },
        (error) => {
          if (!cancelled) job.reject(error);
        },
      );
    };

    void capture();
    return () => {
      cancelled = true;
    };
  }, [job, layout.width, loaded, ready, totalHeight]);

  const rows: Array<ReadonlyArray<DictationMarkupTile>> = [];
  for (let i = 0; i < job.tiles.length; i += layout.columns) {
    rows.push(job.tiles.slice(i, i + layout.columns));
  }

  return (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={styles.hiddenHost}
    >
      <View
        ref={mosaicRef}
        collapsable={false}
        style={[
          styles.canvas,
          {
            width: layout.width,
            height: totalHeight,
            padding: layout.padding,
            gap: layout.gap,
          },
        ]}
      >
        {rows.map((row) => (
          <View key={row[0]?.index ?? 0} style={[styles.row, { gap: layout.gap }]}>
            {row.map((tile) => {
              const legacyStrokeWidth =
                (Math.max(5.5, tile.screen.width * 0.014) /
                  MARKUP_STROKE_WEIGHT_WIDTHS.medium.base) *
                markupPrefs.strokeWidths.base;
              const contentBox = fitTileContentBox(
                tile.screen.width,
                tile.screen.height,
                layout.tileWidth,
                layout.tileHeight,
              );
              const markBadges = layoutMarkBadges({
                strokes: tile.strokes,
                tileWidth: contentBox.width,
                tileHeight: contentBox.height,
              });
              return (
                <View
                  key={tile.index}
                  style={[
                    styles.tile,
                    {
                      width: layout.tileWidth,
                      height: layout.tileHeight + TILE_HEADER_HEIGHT,
                    },
                  ]}
                >
                  <View style={styles.tileHeader}>
                    <Text allowFontScaling={false} style={styles.badgeText}>
                      {tileBadgeText(tile)}
                    </Text>
                  </View>
                  <View style={{ width: layout.tileWidth, height: layout.tileHeight }}>
                    <View
                      style={{
                        position: "absolute",
                        left: contentBox.left,
                        top: contentBox.top,
                        width: contentBox.width,
                        height: contentBox.height,
                      }}
                    >
                      <Image
                        source={{ uri: tile.screen.uri }}
                        style={StyleSheet.absoluteFill}
                        contentFit="fill"
                        cachePolicy="none"
                        onLoad={() => markTileLoaded(tile.index)}
                        onDisplay={() => markTileReady(tile.index)}
                        onError={() => job.reject(new Error("Markup screenshot unavailable"))}
                      />
                      <Svg
                        width="100%"
                        height="100%"
                        style={StyleSheet.absoluteFill}
                        viewBox={`0 0 ${tile.screen.width} ${tile.screen.height}`}
                        preserveAspectRatio="none"
                        fill="none"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        {tile.strokes.map((stroke) => {
                          const strokeColor = stroke.color ?? markupPrefs.inkColor;
                          return stroke.fillPath ? (
                            <Path key={stroke.id} d={stroke.fillPath} fill={strokeColor} />
                          ) : (
                            <Path
                              key={stroke.id}
                              d={stroke.path}
                              stroke={strokeColor}
                              strokeWidth={
                                stroke.strokeWidth !== undefined
                                  ? stroke.strokeWidth *
                                    (tile.screen.width / Math.max(1, stroke.viewportWidth))
                                  : legacyStrokeWidth
                              }
                            />
                          );
                        })}
                      </Svg>
                      {markBadges.map((badge) => {
                        const badgeColor =
                          tile.strokes.find((stroke) => stroke.id === badge.strokeId)?.color ??
                          markupPrefs.inkColor;
                        return (
                          <View
                            key={badge.strokeId}
                            style={[
                              styles.markBadge,
                              {
                                backgroundColor: badgeColor,
                                left: badge.x - badge.radius,
                                top: badge.y - badge.radius,
                                width: badge.radius * 2,
                                height: badge.radius * 2,
                                borderRadius: badge.radius,
                              },
                            ]}
                          >
                            <Text
                              allowFontScaling={false}
                              style={[
                                styles.markBadgeText,
                                { color: resolveMarkupBadgeForeground(badgeColor) },
                              ]}
                            >
                              {String(badge.number)}
                            </Text>
                          </View>
                        );
                      })}
                    </View>
                  </View>
                </View>
              );
            })}
          </View>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  hiddenHost: {
    position: "absolute",
    top: 0,
    left: 0,
    opacity: 0,
  },
  canvas: {
    backgroundColor: "#111216",
    opacity: 1,
  },
  row: {
    flexDirection: "row",
  },
  tile: {
    borderRadius: 10,
    overflow: "hidden",
    borderWidth: 1,
    borderColor: "rgba(255, 255, 255, 0.16)",
    backgroundColor: "#0B0C10",
  },
  tileHeader: {
    height: TILE_HEADER_HEIGHT,
    justifyContent: "center",
    paddingHorizontal: 7,
    backgroundColor: "#16181E",
    borderBottomWidth: 1,
    borderBottomColor: "rgba(255, 255, 255, 0.08)",
  },
  badgeText: {
    color: "#E4E4E7",
    fontSize: 10,
    fontWeight: "700",
    fontVariant: ["tabular-nums"],
  },
  markBadge: {
    position: "absolute",
    alignItems: "center",
    justifyContent: "center",
  },
  markBadgeText: {
    fontSize: 11,
    fontWeight: "800",
    fontVariant: ["tabular-nums"],
    lineHeight: 13,
  },
});
