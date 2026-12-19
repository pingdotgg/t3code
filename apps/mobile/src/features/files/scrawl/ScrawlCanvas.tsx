import { fitImageAttachmentSize } from "@t3tools/client-runtime/image-attachment-size";
import { File } from "expo-file-system";
import type { ReactNode, RefObject } from "react";
import { PixelRatio, Platform, View, type ViewInstance } from "react-native";
import { captureRef, releaseCapture } from "react-native-view-shot";
import {
  useBarOverlap,
  useContentBottomInset,
  usePreventHeaderMinimization,
} from "../../../components/ui/useBarInset";
import type { DictationMarkupStore } from "./dictationMarkupStore";

type ScreenSize = { readonly width: number; readonly height: number };

export type ScrawlCapture = ScreenSize & {
  readonly uri: string;
  readonly sizeBytes: number;
};

export interface ScrawlCanvasProps {
  readonly frameRef: RefObject<ViewInstance | null>;
  readonly active: boolean;
  readonly onCaptureError: () => void;
  readonly onReady: (ready: boolean) => void;
  readonly store: DictationMarkupStore;
  readonly masking: boolean;
  readonly drawing: boolean;
  readonly canvasBottom: number;
}

export function releaseScrawlCapture(uri: string) {
  // On iOS view-shot returns and releases absolute paths. Expo File needs a file URI.
  try {
    releaseCapture(uri.replace(/^file:\/\//, ""));
  } catch {
    // Native module may be absent in an older dev client binary.
  }
}

function snapshotSize({ width, height }: ScreenSize) {
  const density = PixelRatio.get();
  const fit = fitImageAttachmentSize({ width: width * density, height: height * density });
  if (!fit) return {};
  // View-shot accepts points on iOS but physical pixels on Android.
  return Platform.OS === "ios" ? { width: fit.width / density, height: fit.height / density } : fit;
}

export async function captureScrawlScreen(
  view: ViewInstance,
  { width, height }: ScreenSize,
  stale: () => boolean,
): Promise<ScrawlCapture> {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0)
    throw new Error("Scrawl screen unavailable");
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  if (stale()) throw new Error("Scrawl canvas changed");
  const path = await captureRef(view, {
    ...snapshotSize({ width, height }),
    format: "jpg",
    quality: 0.84,
    result: "tmpfile",
  });
  try {
    if (stale()) throw new Error("Scrawl canvas changed");
    const uri = path.startsWith("/") ? `file://${path}` : path;
    const sizeBytes = Number(new File(uri).size);
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0)
      throw new Error("Empty Scrawl snapshot");
    return { width, height, uri, sizeBytes };
  } catch (error) {
    releaseScrawlCapture(path);
    throw error;
  }
}

export function DocumentFrame({ children }: { readonly children: ReactNode }) {
  const top = useBarOverlap();
  const bottom = useContentBottomInset();
  usePreventHeaderMinimization();
  return (
    <View className="flex-1" style={{ paddingTop: top, paddingBottom: bottom }}>
      <View className="flex-1">{children}</View>
    </View>
  );
}
