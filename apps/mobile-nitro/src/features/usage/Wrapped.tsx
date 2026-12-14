import { useAtomValue } from "@effect/atom-react";
import {
  wrappedFrame,
  wrappedSlides,
  wrappedStatus,
  wrappedPosition,
} from "@t3tools/client-runtime/state/wrappedSlides";
import { useMemo, useState } from "react";
import { View, Text } from "nitro-ui-renderer";
import { msg } from "gt-i18n";
import { useMessages, useFormattingLocale } from "../../i18n/messages.ts";
import { Button } from "../../ui/Button.tsx";
import { WebView } from "../../ui/WebView.tsx";
import { wrappedAtom } from "../../state/usage.ts";
import { useScreenSize } from "../thread/embedWidth.ts";
import { useTheme } from "../../ui/theme.ts";

export function Wrapped({ timeZone }: { timeZone: string }) {
  const m = useMessages();
  const [open, setOpen] = useState(false);
  return open ? (
    <Story timeZone={timeZone} close={() => setOpen(false)} />
  ) : (
    <Button fullWidth label={m(msg("T3 Wrapped 2026"))} onPress={() => setOpen(true)} />
  );
}

function Story({ timeZone, close }: { timeZone: string; close: () => void }) {
  const m = useMessages();
  const locale = useFormattingLocale();
  const theme = useTheme();
  const { summaries, pending, expected, retry } = useAtomValue(wrappedAtom(timeZone));
  const pages = useMemo(
    () => (pending ? [] : wrappedSlides(summaries, timeZone, locale, m)),
    [summaries, pending, timeZone, locale, m],
  );
  const [position, setPosition] = useState<string>();
  const { index, page, next: nextId, previous } = wrappedPosition(pages, position);
  const status = wrappedStatus(summaries.length, expected, pending, !page, m);
  const { width, height } = useScreenSize();
  const frameWidth = Math.max(1, width - 40);
  const frame = useMemo(() => wrappedFrame(page, frameWidth, height), [page, frameWidth, height]);
  return (
    <View layout={{ gap: 8 }}>
      {status ? (
        <Text fontSize={14} color={theme.secondary}>
          {status}
        </Text>
      ) : null}
      {page ? (
        <WebView
          allowedURLs={["about:blank"]}
          source={frame.source}
          javaScriptEnabled={false}
          nested
          scrollEnabled={false}
          layout={{ height: frame.height }}
          ephemeral
        />
      ) : null}
      <View layout={{ flexDirection: "row", justifyContent: "center", gap: 6, flexWrap: "wrap" }}>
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
