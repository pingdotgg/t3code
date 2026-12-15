import { Platform } from "nitro-ui-core";
import * as Base64 from "effect/encoding/Base64";
import * as Result from "effect/Result";
import { shareFile } from "../../ui/uikit.ts";
import { useAtomValue } from "@effect/atom-react";
import {
  wrappedFrame,
  wrappedShareSource,
  wrappedFileName,
  wrappedSlides,
  wrappedStatus,
  wrappedPosition,
} from "@t3tools/client-runtime/state/wrappedSlides";
import { useMemo, useState } from "react";
import { View, Text, type ViewProps } from "nitro-ui-renderer";
import { msg } from "gt-i18n";
import { useMessages, useFormattingLocale } from "../../i18n/messages.ts";
import { Button } from "../../ui/Button.tsx";
import { WebView } from "../../ui/WebView.tsx";
import { wrappedAtom } from "../../state/usage.ts";
import { useScreenSize } from "../thread/embedWidth.ts";
import { PresentedGroup } from "../../navigation/createSheetStackNavigator.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { savePreferences } from "../../state/preferences.ts";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";

function StoryControl({
  label,
  onPress,
  children,
  layout,
}: Pick<ViewProps, "layout" | "children"> & { label: string; onPress: () => void }) {
  return (
    <View layout={layout}>
      {children}
      <MenuOverlay items={[]} onSelect={() => {}} onPress={onPress} accessibilityTitle={label} />
    </View>
  );
}

export function WrappedInvitation() {
  const m = useMessages();
  const [open, setOpen] = useState(false);
  return (
    <View
      layout={{
        marginLeft: 12,
        marginRight: 12,
        marginTop: 4,
        marginBottom: 4,
        flexDirection: "row",
        alignItems: "center",
      }}
      style={{ background: "#111827", cornerRadius: 16 }}
    >
      <StoryControl
        label={m(msg("T3 Wrapped 2026"))}
        onPress={() => setOpen(true)}
        layout={{ flex: 1, flexDirection: "row", alignItems: "center", padding: 14, gap: 10 }}
      >
        <Icon name="sparkles" size={24} color="#ffcf55" />
        <Text fontSize={16} fontWeight="bold" color="#f1f3f7" layout={{ flexShrink: 1 }}>
          {m(msg("T3 Wrapped 2026"))}
        </Text>
        <Icon name="arrow.up.right" size={16} color="#93f2da" />
      </StoryControl>
      <StoryControl
        label={m(msg("Dismiss"))}
        onPress={() => void savePreferences({ wrapped2026Dismissed: true })}
        layout={{ width: 44, height: 44, justifyContent: "center", alignItems: "center" }}
      >
        <Icon name="xmark" size={16} color="#a6caff" />
      </StoryControl>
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
    <PresentedGroup presentation="fullScreenModal" detents={[]} onDismiss={props.close}>
      <Story {...props} />
    </PresentedGroup>
  );
}

function Story({ timeZone, close }: StoryProps) {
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
  const frame = useMemo(() => wrappedFrame(page, width, height), [page, width, height]);
  const inset = useSafeArea("top", "bottom", "left", "right");
  const color = page?.fg ?? theme.primaryText;
  return (
    <View
      style={{ background: page?.bg ?? theme.screen }}
      layout={{
        flex: 1,
        paddingTop: inset.top,
        paddingBottom: inset.bottom,
        paddingLeft: inset.left,
        paddingRight: inset.right,
      }}
    >
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: 16,
          paddingRight: 8,
          gap: 4,
        }}
      >
        {pages.map((slide, i) => (
          <View
            key={slide.id}
            layout={{ height: 3, flex: 1 }}
            style={{ background: color, cornerRadius: 2, opacity: i <= index ? 1 : 0.22 }}
          />
        ))}
        <View layout={{ flex: page ? 0 : 1 }} />
        <StoryControl
          label={m(msg("Close"))}
          onPress={close}
          layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
        >
          <Icon name="xmark" color={color} size={18} />
        </StoryControl>
      </View>
      {page && (
        <View layout={{ flex: 1 }}>
          <WebView
            allowedURLs={["about:blank"]}
            source={frame.source}
            javaScriptEnabled={false}
            scrollEnabled={false}
            layout={{ flex: 1 }}
            ephemeral
          />
          <View
            layout={{
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              flexDirection: "row",
            }}
          >
            {index > 0 && (
              <StoryControl
                layout={{ flex: 1 }}
                label={m(msg("Previous"))}
                onPress={() => setPosition(previous)}
              />
            )}
            <StoryControl
              layout={{
                flex: 2,
                alignItems: "flex-end",
                justifyContent: "center",
                paddingRight: 12,
              }}
              label={index === pages.length - 1 ? m(msg("Replay")) : m(msg("Next"))}
              onPress={() => setPosition(nextId)}
            >
              {index === pages.length - 1 && (
                <Icon name="arrow.clockwise" color={color} size={22} />
              )}
            </StoryControl>
          </View>
        </View>
      )}
      {page?.id === "Recap" && <ShareRecap portrait={page.mobile} />}
      {status ? (
        <Text fontSize={14} color={color} textAlign="center">
          {status}
        </Text>
      ) : null}
      {retry && !pending ? <Button label={m(msg("Retry"))} onPress={retry} /> : null}
    </View>
  );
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
      const bytes = Base64.decode(png);
      if (Result.isFailure(bytes)) return fail();
      const shared = await shareFile(bytes.success, wrappedFileName);
      // iOS also returns false when the user dismisses the sheet.
      if (!shared && Platform.OS === "android") return fail();

      setState("idle");
    } catch {
      fail();
    }
  }

  return (
    <View layout={{ alignItems: "center", paddingBottom: 8 }}>
      <Button
        tone="primary"
        icon="square.and.arrow.up"
        disabled={state === "sharing" || state === "rendering"}
        label={m(msg("Share"))}
        onPress={() => setState("rendering")}
      />
      {state === "rendering" && (
        <WebView
          layout={{ position: "absolute", width: 1, height: 1 }}
          source={source}
          allowedURLs={["about:blank"]}
          ephemeral
          onMessage={(data) => void share(data)}
          onLoadError={fail}
          onTerminate={fail}
        />
      )}
      {state === "error" && (
        <Text fontSize={14} color="#111827">
          {m(msg("Could not share file"))}
        </Text>
      )}
    </View>
  );
}
