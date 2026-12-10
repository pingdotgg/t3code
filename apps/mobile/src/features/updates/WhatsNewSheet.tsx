import { useNavigation } from "@react-navigation/native";
import type { WhatsNewEntry, WhatsNewHighlight } from "@t3tools/shared/whatsNew";
import { Image } from "expo-image";
import { T, useGT } from "gt-react-native";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { MediaVideoPlayer } from "../../components/MediaVideoPlayer";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useReduceMotionEnabled } from "../../lib/appState";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { useWhatsNewRequest } from "./whatsNew";

function Highlight({ highlight }: { readonly highlight: WhatsNewHighlight }) {
  const reduceMotion = useReduceMotionEnabled();
  const { media, link } = highlight;
  return (
    <View className="gap-2">
      {media?.kind === "video" ? (
        <MediaVideoPlayer
          uri={media.src}
          name={media.alt}
          thumbnailKey={media.src}
          visible
          autoPlay={!reduceMotion}
          hideMoreActions
        />
      ) : null}
      {media?.kind === "image" ? (
        <Image
          source={{ uri: media.src }}
          accessibilityLabel={media.alt}
          contentFit="cover"
          style={{ width: "100%", aspectRatio: media.width / media.height, borderRadius: 12 }}
        />
      ) : null}
      <Pressable
        disabled={!link}
        accessibilityRole={link ? "link" : "text"}
        onPress={() => link && void tryOpenWebLink(link)}
      >
        <Text className="font-t3-medium text-base text-foreground">{highlight.title}</Text>
        <Text className="text-sm text-foreground-muted">{highlight.body}</Text>
      </Pressable>
    </View>
  );
}

function Entry({ entry, older }: { readonly entry: WhatsNewEntry; readonly older: boolean }) {
  return (
    <View className={older ? "gap-4 border-t border-border pt-4" : "gap-4"}>
      {older ? (
        <View className="gap-1">
          <Text className="text-xs text-foreground-muted">{entry.version}</Text>
          <Text className="font-t3-medium text-lg text-foreground">{entry.headline}</Text>
          <Text className="text-sm text-foreground-muted">{entry.note}</Text>
        </View>
      ) : null}
      {entry.highlights.map((highlight) => (
        <Highlight key={highlight.title} highlight={highlight} />
      ))}
    </View>
  );
}

export function WhatsNewSheet() {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const request = useWhatsNewRequest();
  const latest = request?.entries[0];
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <AppBar title={gt`What's new`} onClose={() => navigation.goBack()} />
      {request && latest ? (
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          showsVerticalScrollIndicator={false}
          className="flex-1"
          contentContainerClassName="gap-6 px-5 pt-4"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
        >
          {latest.banner ? (
            <Image
              source={{ uri: latest.banner.src }}
              accessibilityLabel={latest.banner.alt}
              contentFit="cover"
              style={{
                width: "100%",
                aspectRatio: latest.banner.width / latest.banner.height,
                borderRadius: 16,
              }}
            />
          ) : null}
          <View className="gap-2">
            <Text className="text-xs text-foreground-muted">
              {gt`What's new in ${{ version: latest.version }}`}
            </Text>
            <Text className="font-t3-semibold text-2xl text-foreground">{latest.headline}</Text>
            <Text className="text-base text-foreground-muted">{latest.note}</Text>
          </View>
          {request.entries.map((entry, index) => (
            <Entry key={entry.version} entry={entry} older={index > 0} />
          ))}
          {request.truncated ? (
            <Text className="text-sm text-foreground-muted">
              <T>Earlier releases are on the releases page.</T>
            </Text>
          ) : null}
          <Button
            tone="secondary"
            label={gt`See all releases`}
            onPress={() => void tryOpenWebLink(request.releasesUrl)}
          />
        </ScrollView>
      ) : null}
    </View>
  );
}
