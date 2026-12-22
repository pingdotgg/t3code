import { wrappedWebDocument } from "@t3tools/client-runtime/state/wrapped";
import type { WrappedStoryModel } from "@t3tools/shared/wrappedStoryModel";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { View } from "nitro-ui-renderer";
import { useEffect, useMemo, useRef, useState } from "react";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import { t3Platform } from "../../platform/native.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { decodeDataImageUri } from "../../ui/dataImageUri.ts";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { alert, shareBase64File } from "../../ui/uikit.ts";
import { type PostToPage, WebView } from "../../ui/WebView.tsx";
import { saveMediaUrlToLibrary } from "../files/FilePreviews.tsx";

type Frame = "light" | "dark";
type ImageAction = "save" | "share";

interface CardMessage {
  readonly type?: string;
  readonly dataUrl?: string | null;
}

const FRAME_OPTIONS = [
  { value: "dark", label: msg({ context: "dark appearance" })`Dark` },
  { value: "light", label: msg({ context: "light appearance" })`Light` },
] as const;

const PNG_CACHE_PATH = "wrapped/share-card.png";
const PNG_COPY_PATH = "wrapped/share-card-copy.png";

// Large and only needed on the last slide, so it stays out of the launch path.
const loadBundle = () =>
  import("../../../../mobile/src/features/wrapped/wrappedWebBundle.generated.json", {
    with: { type: "json" },
  });

/**
 * The share card, drawn by the same page as apps/mobile and web so its text, layout and PNG match
 * theirs; the frame picker, saving and sharing are native.
 */
export function WrappedShareCard(props: {
  readonly model: WrappedStoryModel;
  readonly appearance: Frame;
  readonly background: string;
}) {
  const m = useMessages();
  const locale = useLocale();
  const [bundle, setBundle] = useState<Awaited<ReturnType<typeof loadBundle>>["default"]>();
  const [frame, setFrame] = useState<Frame>(props.appearance);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState<ImageAction | null>(null);
  const [generation, setGeneration] = useState(0);
  const post = useRef<PostToPage | null>(null);
  const { model, appearance, background } = props;
  const source = useMemo(
    () =>
      bundle && {
        html: wrappedWebDocument({ bundle, model, view: "card", appearance, locale, background }),
      },
    [bundle, model, appearance, locale, background],
  );

  useEffect(() => {
    let active = true;
    void loadBundle().then((loaded) => {
      if (active) setBundle(loaded.default);
    });
    return () => {
      active = false;
    };
  }, []);

  const fail = (action: ImageAction) =>
    alert(
      action === "save" ? m(msg("Could not save image")) : m(msg("Could not share file")),
      m(msg("Try again.")),
    );

  const request = (action: ImageAction) => {
    setBusy(action);
    post.current?.({ type: "export" });
  };

  const finish = async (action: ImageAction, dataUrl: string | null) => {
    const name = `t3-code-wrapped-${model.year}.png`;
    try {
      if (dataUrl === null) {
        fail(action);
      } else if (action === "share") {
        const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
        // On iOS `false` also means the share sheet was dismissed.
        if (!(await shareBase64File(base64, name)) && Platform.OS === "android") fail(action);
      } else {
        const bytes = decodeDataImageUri(dataUrl);
        if (bytes === null) throw new Error("The card is not an image");
        const platform = t3Platform();
        await platform.writeCacheFileBytes(PNG_CACHE_PATH, bytes);
        const url = await platform.copyCacheFile(PNG_CACHE_PATH, PNG_COPY_PATH);
        await saveMediaUrlToLibrary(url, { name, mimeType: "image/png" }, m);
        await platform.removeCacheFiles("wrapped");
      }
    } catch {
      fail(action);
    }
    setBusy(null);
  };

  return (
    <View layout={{ flex: 1, gap: 14 }}>
      <View layout={{ flex: 1 }}>
        {source ? (
          <WebView
            key={generation}
            source={source}
            allowedURLs={["about:blank"]}
            ephemeral
            nested
            scrollEnabled={false}
            onAttach={(send) => {
              post.current = send;
              return () => {
                post.current = null;
              };
            }}
            onLoadEnd={() => {
              setReady(true);
              post.current?.({ type: "frame", frame });
            }}
            onMessage={(data) => {
              const message = JSON.parse(data) as CardMessage;
              if (message.type === "card-png" && busy) void finish(busy, message.dataUrl ?? null);
            }}
            onTerminate={() => {
              setReady(false);
              setBusy(null);
              setGeneration((value) => value + 1);
            }}
            layout={{ flex: 1 }}
          />
        ) : null}
        {ready ? null : (
          <View
            layout={{
              position: "absolute",
              top: 0,
              right: 0,
              bottom: 0,
              left: 0,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <ActivityIndicator />
          </View>
        )}
      </View>
      <SegmentedControl
        options={FRAME_OPTIONS.map((option) => ({ ...option, label: m(option.label) }))}
        selected={frame}
        onSelect={(next) => {
          setFrame(next);
          post.current?.({ type: "frame", frame: next });
        }}
      />
      <View layout={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 10 }}>
        <Button
          label={m(msg("Save image"))}
          icon="tray.and.arrow.down"
          disabled={!ready || busy !== null}
          onPress={() => request("save")}
        />
        <Button
          label={m(msg("Share"))}
          icon="square.and.arrow.up"
          tone="primary"
          disabled={!ready || busy !== null}
          onPress={() => request("share")}
        />
      </View>
    </View>
  );
}
