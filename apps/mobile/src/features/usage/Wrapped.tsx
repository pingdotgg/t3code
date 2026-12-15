import { useAtomValue } from "@effect/atom-react";
import {
  wrappedBannerArt,
  wrappedFrame,
  wrappedShareSource,
  wrappedFileName,
  wrappedSlides,
  wrappedStatus,
  wrappedPosition,
} from "@t3tools/client-runtime/state/wrappedSlides";
import { useMemo, useState } from "react";
import { Modal, Pressable, StatusBar, View, useWindowDimensions } from "react-native";
import { WebView } from "react-native-webview";
import { msg, useMessages } from "gt-react-native";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { Button } from "../../components/ui/Button";
import { AppText } from "../../components/ui/AppText";
import { AsyncResult } from "effect/reactivity";
import { SafeAreaView } from "react-native-safe-area-context";
import { SvgXml } from "react-native-svg";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { wrappedInvitationAtom, wrappedAtom } from "../../state/usage";

const bannerArt = wrappedBannerArt();

export function WrappedInvitation() {
  const m = useMessages();
  const eligible = useAtomValue(wrappedInvitationAtom);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const save = useAtomCommand(saveMobilePreferences);
  const [open, setOpen] = useState(false);

  if (
    !open &&
    (!eligible || !AsyncResult.isSuccess(preferences) || preferences.value.wrapped2026Dismissed)
  )
    return null;
  return (
    <View className="mx-3 my-1 flex-row items-center overflow-hidden rounded-2xl bg-[#111827]">
      <Pressable
        accessibilityRole="button"
        onPress={() => setOpen(true)}
        className="flex-1 flex-row items-center gap-2 py-2 pl-2 active:opacity-70"
      >
        <SvgXml xml={bannerArt} width={78} height={38} />
        <AppText className="flex-1 text-base font-bold text-[#f1f3f7]">
          {m(msg("T3 Wrapped 2026"))}
        </AppText>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={m(msg("Dismiss"))}
        onPress={() => void save({ transform: () => ({ wrapped2026Dismissed: true }) })}
        className="size-14 items-center justify-center"
      >
        <AppText className="text-xl text-[#a6caff]">×</AppText>
      </Pressable>
      {open && (
        <StoryModal
          timeZone={new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"}
          close={() => setOpen(false)}
        />
      )}
    </View>
  );
}

export function Wrapped({ timeZone }: { timeZone: string }) {
  const m = useMessages();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button fullWidth label={m(msg("T3 Wrapped 2026"))} onPress={() => setOpen(true)} />
      {open && <StoryModal timeZone={timeZone} close={() => setOpen(false)} />}
    </>
  );
}

type StoryProps = { timeZone: string; close: () => void };
function StoryModal(props: StoryProps) {
  return (
    <Modal animationType="slide" onRequestClose={props.close}>
      <Story {...props} />
    </Modal>
  );
}

function Story({ timeZone, close }: StoryProps) {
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
  const { width, height } = useWindowDimensions();
  const frame = useMemo(() => wrappedFrame(page, width, height), [page, width, height]);
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: page?.bg }}>
      <StatusBar hidden />
      <View className="flex-row items-center gap-1 pl-4 pr-2">
        {pages.map((slide, i) => (
          <View
            key={slide.id}
            className="h-1 flex-1 rounded-full"
            style={{ backgroundColor: page?.fg, opacity: i <= index ? 1 : 0.22 }}
          />
        ))}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={m(msg("Close"))}
          onPress={close}
          className="ml-auto size-14 items-center justify-center"
        >
          <AppText className="text-2xl" style={{ color: page?.fg }}>
            ×
          </AppText>
        </Pressable>
      </View>
      {page && (
        <View className="flex-1">
          <WebView
            source={frame.source}
            style={{ backgroundColor: "transparent" }}
            containerStyle={{ backgroundColor: page.bg }}
            javaScriptEnabled={false}
            scrollEnabled={false}
            originWhitelist={["*"]}
            accessibilityLabel={page.description}
          />
          <View className="absolute inset-0 flex-row">
            {index > 0 && (
              <Pressable
                className="flex-1"
                accessibilityRole="button"
                accessibilityLabel={m(msg("Previous"))}
                onPress={() => setPosition(previous)}
              />
            )}
            <Pressable
              style={{ flex: 2 }}
              className="items-end justify-center pr-3"
              accessibilityRole="button"
              accessibilityLabel={index === pages.length - 1 ? m(msg("Replay")) : m(msg("Next"))}
              onPress={() => setPosition(nextId)}
            >
              {index === pages.length - 1 && (
                <AppText className="text-2xl" style={{ color: page.fg }}>
                  ↻
                </AppText>
              )}
            </Pressable>
          </View>
        </View>
      )}
      {page?.id === "Recap" && <ShareRecap portrait={page.mobile} />}
      {status ? (
        <AppText className="text-center text-sm" style={{ color: page?.fg }}>
          {status}
        </AppText>
      ) : null}
      {retry && !pending ? (
        <Pressable
          accessibilityRole="button"
          onPress={retry}
          className="min-h-14 items-center justify-center"
        >
          <AppText className="font-semibold underline" style={{ color: page?.fg }}>
            {m(msg("Retry"))}
          </AppText>
        </Pressable>
      ) : null}
    </SafeAreaView>
  );
}

async function sharePng(png: string) {
  const { File, Paths } = await import("expo-file-system");
  const { shareAsync } = await import("expo-sharing");
  const file = new File(Paths.cache, wrappedFileName);
  file.create({ overwrite: true });
  try {
    await file.write(png, { encoding: "base64" });
    await shareAsync(file.uri, { mimeType: "image/png", UTI: "public.png" });
  } finally {
    if (file.exists) file.delete();
  }
}

function ShareRecap({ portrait }: { portrait: string }) {
  const m = useMessages();
  const [state, setState] = useState<"idle" | "rendering" | "sharing" | "error">("idle");
  const source = useMemo(() => wrappedShareSource(portrait), [portrait]);
  const fail = () => setState("error");
  async function share(png: string) {
    if (state !== "rendering" || !png.startsWith("iVBORw0KGgo")) return fail();
    setState("sharing");
    try {
      await sharePng(png);
      setState("idle");
    } catch {
      fail();
    }
  }

  return (
    <View className="self-center pb-2">
      <Button
        tone="primary"
        icon="square.and.arrow.up"
        loading={state === "sharing" || state === "rendering"}
        label={m(msg({ context: "verb, opens the system share sheet" })`Share`)}
        onPress={() => setState("rendering")}
      />
      {state === "rendering" && (
        <View className="absolute size-px overflow-hidden" pointerEvents="none">
          <WebView
            source={source}
            originWhitelist={["*"]}
            onMessage={(e) => void share(e.nativeEvent.data)}
            onError={fail}
            onContentProcessDidTerminate={fail}
          />
        </View>
      )}
      {state === "error" && (
        <AppText className="text-sm text-[#111827]">{m(msg("Could not share file"))}</AppText>
      )}
    </View>
  );
}
