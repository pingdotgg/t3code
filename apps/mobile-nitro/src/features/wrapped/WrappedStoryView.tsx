import { toSystemLocaleTag } from "@t3tools/client-runtime/locales";
import { wrappedWebDocument } from "@t3tools/client-runtime/state/wrapped";
import type { WrappedReport } from "@t3tools/shared/wrappedReport";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { View } from "nitro-ui-renderer";
import { useEffect, useMemo, useState } from "react";

import { useDevice24HourClock } from "../../i18n/deviceClock.ts";
import { useFormattingLocale, useLocale, useMessages } from "../../i18n/messages.ts";
import { t3Platform } from "../../platform/native.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { decodeDataImageUri } from "../../ui/dataImageUri.ts";
import { alert, shareBase64File } from "../../ui/uikit.ts";
import { WebView } from "../../ui/WebView.tsx";
import { saveMediaUrlToLibrary } from "../files/FilePreviews.tsx";

interface StoryMessage {
  readonly type?: string;
  readonly dataUrl?: string;
}

function decodeMessage(data: string): StoryMessage {
  try {
    return JSON.parse(data) as StoryMessage;
  } catch {
    return {};
  }
}

const PNG_CACHE_PATH = "wrapped/share-card.png";
const PNG_COPY_PATH = "wrapped/share-card-copy.png";

// Large and only needed here, so it stays out of the launch path.
const loadBundle = () =>
  import("../../../../mobile/src/features/wrapped/wrappedWebBundle.generated.json", {
    with: { type: "json" },
  });

/** The story as web and apps/mobile play it. Saving and sharing the card are native. */
export function WrappedStoryView(props: {
  readonly report: WrappedReport;
  readonly appearance: "light" | "dark";
  readonly background: string;
  readonly insets: { readonly top: number; readonly bottom: number };
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const locale = useLocale();
  const formattingLocale = toSystemLocaleTag(
    useFormattingLocale(),
    useDevice24HourClock() ? "h23" : "h12",
  );
  const [bundle, setBundle] = useState<Awaited<ReturnType<typeof loadBundle>>["default"]>();
  const [ready, setReady] = useState(false);
  const [generation, setGeneration] = useState(0);
  const { report, appearance, background, onClose } = props;
  const { top, bottom } = props.insets;
  const source = useMemo(
    () =>
      bundle && {
        html: wrappedWebDocument({
          bundle,
          report,
          appearance,
          locale,
          formattingLocale,
          background,
          insets: { top, bottom },
          savesImages: true,
        }),
      },
    [bundle, report, appearance, locale, formattingLocale, background, top, bottom],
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

  const name = `t3-code-wrapped-${report.year}.png`;
  const share = async (dataUrl: string) => {
    const shared = await shareBase64File(dataUrl.slice(dataUrl.indexOf(",") + 1), name).catch(
      () => false,
    );
    // On iOS `false` also means the share sheet was dismissed.
    if (!shared && Platform.OS === "android") {
      alert(m(msg("Could not share file")), m(msg("Try again.")));
    }
  };
  const save = async (dataUrl: string) => {
    try {
      const bytes = decodeDataImageUri(dataUrl);
      if (bytes === null) throw new Error("The card is not an image");
      const platform = t3Platform();
      await platform.writeCacheFileBytes(PNG_CACHE_PATH, bytes);
      const url = await platform.copyCacheFile(PNG_CACHE_PATH, PNG_COPY_PATH);
      await saveMediaUrlToLibrary(url, { name, mimeType: "image/png" }, m);
      await platform.removeCacheFiles("wrapped");
    } catch {
      alert(m(msg("Could not save image")), m(msg("Try again.")));
    }
  };

  return (
    <View layout={{ flex: 1 }} style={{ background }}>
      {source ? (
        <WebView
          key={generation}
          source={source}
          allowedURLs={["about:blank"]}
          ephemeral
          nested
          scrollEnabled={false}
          onLoadEnd={() => setReady(true)}
          onMessage={(data) => {
            const message = decodeMessage(data);
            if (message.type === "close") onClose();
            else if (message.type === "share-png" && message.dataUrl) void share(message.dataUrl);
            else if (message.type === "save-png" && message.dataUrl) void save(message.dataUrl);
          }}
          onTerminate={() => {
            setReady(false);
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
  );
}
