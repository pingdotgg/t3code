import { useAtomValue } from "@effect/atom-react";
import {
  wrappedFrame,
  wrappedSlides,
  wrappedStatus,
  wrappedPosition,
} from "@t3tools/client-runtime/state/wrappedSlides";
import { useMemo, useState } from "react";
import { View, useWindowDimensions } from "react-native";
import { WebView } from "react-native-webview";
import { msg, useMessages } from "gt-react-native";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { Button } from "../../components/ui/Button";
import { AppText } from "../../components/ui/AppText";
import { wrappedAtom } from "../../state/usage";

export function Wrapped({ timeZone, width }: { timeZone: string; width: number }) {
  const m = useMessages();
  const [open, setOpen] = useState(false);
  return open ? (
    <Story width={width} timeZone={timeZone} close={() => setOpen(false)} />
  ) : (
    <Button fullWidth label={m(msg("T3 Wrapped 2026"))} onPress={() => setOpen(true)} />
  );
}

function Story({ width, timeZone, close }: { width: number; timeZone: string; close: () => void }) {
  const m = useMessages();
  const locale = useFormattingLocale();

  const { summaries, pending, expected, retry } = useAtomValue(wrappedAtom(timeZone));
  const pages = useMemo(
    () => (pending ? [] : wrappedSlides(summaries, timeZone, locale, m)),
    [summaries, pending, timeZone, locale, m],
  );
  const [position, setPosition] = useState<string>();
  const { index, page, next: nextId, previous } = wrappedPosition(pages, position);
  const status = wrappedStatus(summaries.length, expected, pending, !page, m);
  const { height } = useWindowDimensions();
  const frame = useMemo(() => wrappedFrame(page, width, height), [page, width, height]);
  return (
    <View className="gap-2">
      {status ? <AppText>{status}</AppText> : null}
      {page ? (
        <WebView
          source={frame.source}
          javaScriptEnabled={false}
          scrollEnabled={false}
          containerStyle={{ height: frame.height, flex: 0 }}
          originWhitelist={["*"]}
          accessibilityLabel={page.description}
        />
      ) : null}
      <View className="flex-row flex-wrap justify-center gap-1">
        {page ? (
          <>
            <Button
              disabled={!index}
              label={m(msg("Previous"))}
              onPress={() => setPosition(previous)}
            />
            <Button
              tone="primary"
              label={index === pages.length - 1 ? m(msg("Replay")) : m(msg("Next"))}
              onPress={() => setPosition(nextId)}
            />
          </>
        ) : null}
        {retry && !pending ? <Button label={m(msg("Retry"))} onPress={retry} /> : null}
        <Button tone="text" label={m(msg("Close"))} onPress={close} />
      </View>
    </View>
  );
}
