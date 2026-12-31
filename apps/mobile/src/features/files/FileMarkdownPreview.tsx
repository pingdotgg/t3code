import { allowsPreviewTunnel } from "@t3tools/contracts/managedPolicy";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { resolveMobileMarkdownMediaSource } from "../../lib/markdownMediaSource";
import { getBrowseDirectoryPath } from "@t3tools/client-runtime/state/projects";
import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { View } from "react-native";
import { LegendList } from "@legendapp/list/react-native";
import { splitMarkdown, withMarkdownDefinitions } from "@t3tools/shared/markdownChunks";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { useUnadjustedBottomInset } from "../../components/ui/useBarInset";

import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { loopbackUrlForDevice } from "../browser/browserTabs";
import { useOpenLocalPreview } from "../browser/useOpenLocalPreview";
import { resolveNativeMarkdownTypography } from "../../lib/appearancePreferences";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import {
  ThreadMarkdownImage,
  ThreadMarkdownImageView,
  ThreadMarkdownImageUnavailable,
} from "../threads/ThreadMarkdownImage";
import { ThreadMarkdownVideo } from "../threads/ThreadMarkdownVideo";
import {
  markdownFileEmbedLabel,
  resolveMarkdownMediaPreview,
  retargetMarkdownMediaPreview,
} from "../../lib/markdownMedia";
import {
  normalizeNativeMarkdownUrl,
  resolveMarkdownLinkPresentation,
} from "../../lib/markdownLinks";
import { AppText as Text } from "../../components/ui/AppText";
import { VideoPreviewModal, type VideoPreviewSource } from "../../components/ui/VideoPreviewModal";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { useMarkdownImageSource } from "../../native/useMarkdownImageSource";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import {
  SelectableMarkdownText,
  type MarkdownImageRenderer,
  type NativeMarkdownTextStyle,
} from "../../native/SelectableMarkdownText";
import {
  fileRoutePathSegments,
  resolveMarkdownFileLinkPath,
  resolveWorkspaceFilePath,
} from "./filePath";
import { SourceFileSurface } from "./SourceFileSurface";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";

interface MarkdownPreviewStyles {
  readonly nativeTextStyle: NativeMarkdownTextStyle;
}

export function useMarkdownPreviewStyles(): MarkdownPreviewStyles {
  const { appearance, fontFamilies, monoFontFamily } = useAppearancePreferences();
  const nativeMarkdownTypography = resolveNativeMarkdownTypography(appearance.baseFontSize);
  const theme = useUniwindTheme();
  const body = theme["--color-md-body"];
  const strong = theme["--color-md-strong"];
  const link = theme["--color-md-link"];
  const blockquoteBorder = theme["--color-md-blockquote-border"];
  const codeBackground = theme["--color-md-code-bg"];
  const codeText = theme["--color-md-code-text"];
  const horizontalRule = theme["--color-md-hr"];
  const regularFontFamily = fontFamilies.regular;
  const boldFontFamily = fontFamilies.bold;

  return {
    nativeTextStyle: {
      color: body,
      strongColor: strong,
      mutedColor: body,
      linkColor: link,
      inlineCodeColor: codeText,
      codeColor: codeText,
      codeBackgroundColor: codeBackground,
      codeBlockBackgroundColor: codeBackground,
      fileTextColor: codeText,
      quoteMarkerColor: blockquoteBorder,
      dividerColor: horizontalRule,
      fontSize: nativeMarkdownTypography.fontSize,
      lineHeight: nativeMarkdownTypography.lineHeight,
      headingFontSizes: nativeMarkdownTypography.headingFontSizes,
      fontFamily: regularFontFamily,
      headingFontFamily: boldFontFamily,
      boldFontFamily,
      monoFontFamily,
    },
  };
}

const SPLIT_SLICE_MS = 24;

/** The file's pieces so far. Splitting megabytes takes seconds here, so later ones follow in slices. */
function useMarkdownSplit(markdown: string) {
  const [current, setCurrent] = useState(() => ({
    markdown,
    split: splitMarkdown(markdown, { budgetMs: SPLIT_SLICE_MS }),
  }));
  let { split } = current;
  if (current.markdown !== markdown) {
    split = splitMarkdown(markdown, { budgetMs: SPLIT_SLICE_MS });
    setCurrent({ markdown, split });
  }
  const pending = !split.tooLarge && split.end < markdown.length;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- goes on splitting on a timer, so touches are handled between slices
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() =>
      setCurrent({
        markdown,
        split: splitMarkdown(markdown, { previous: split, budgetMs: SPLIT_SLICE_MS }),
      }),
    );
    return () => clearTimeout(timer);
  }, [markdown, split, pending]);
  return split;
}

export function FileMarkdownPreview(props: {
  readonly cwd: string;
  readonly captured?: boolean;
  readonly environmentId: EnvironmentId;
  readonly markdown: string;
  readonly relativePath: string;
  readonly threadId: ThreadId | null;
  readonly onRefresh?: () => Promise<void> | void;
}) {
  const navigation = useNavigation();
  const openLocalPreview = useOpenLocalPreview();
  const gt = useGT();
  const bottomInset = useUnadjustedBottomInset();
  const [isPullRefreshing, setIsPullRefreshing] = useState(false);
  const [expandedFile, setExpandedFile] = useState<FilePreviewSource | null>(null);
  const [expandedVideo, setExpandedVideo] = useState<VideoPreviewSource | null>(null);
  const handlePullToRefresh = async () => {
    if (!props.onRefresh) {
      return;
    }
    setIsPullRefreshing(true);
    // RefreshControl only needs the spinner cleared; the caller surfaces its own errors.
    await settlePromise(async () => props.onRefresh?.());
    setIsPullRefreshing(false);
  };
  const markdownDirectory = getBrowseDirectoryPath(
    resolveWorkspaceFilePath(props.cwd, props.relativePath),
  );
  const mediaContext = {
    environmentId: props.environmentId,
    threadId: props.threadId ?? undefined,
    workspaceRoot: markdownDirectory,
    captured: props.captured,
  };
  const resolvePreview = (href: string, imageEmbed: boolean) => {
    const preview = resolveMarkdownMediaPreview(href, { ...mediaContext, imageEmbed });
    const reference = preview?.source.actionsSource?.reference;
    // Links start at the document, but file actions use paths relative to the workspace.
    return preview && reference?.kind === "file"
      ? retargetMarkdownMediaPreview(preview, reference.path, props.cwd)
      : preview;
  };
  const renderImage: MarkdownImageRenderer = (image) => {
    const media = resolveMobileMarkdownMediaSource(image.href, {
      ...mediaContext,
      imageEmbed: true,
    });
    const preview = resolvePreview(image.href, true);
    const fileLink = resolveMarkdownLinkPresentation(image.href);
    if (
      (preview && preview.kind !== "image" && preview.kind !== "video") ||
      (!props.captured && fileLink.kind === "file" && fileLink.line !== undefined)
    ) {
      const name =
        preview?.source.name ?? (fileLink.kind === "file" ? fileLink.label : gt`Open file`);
      return (
        <Text
          accessibilityRole="link"
          accessibilityLabel={gt`Open ${{ name }}`}
          onPress={() => openMedia(image.href, true)}
          style={{ color: styles.nativeTextStyle.linkColor }}
        >
          {name}
        </Text>
      );
    }
    if (media?.access === "direct") {
      if (media.kind === "video") {
        return (
          <ThreadMarkdownVideo
            source={{
              type: "media",
              name: media.name,
              mimeType: media.mimeType,
              uri: normalizeNativeMarkdownUrl(media.uri),
              actionsSource: preview?.source.actionsSource,
            }}
            thumbnailVisible
          />
        );
      }
      return (
        <ThreadMarkdownImageView
          uri={normalizeNativeMarkdownUrl(media.uri)}
          sourceKey={media.uri}
          unavailable={false}
          alt={image.alt}
          format={media.mimeType === "image/svg+xml" ? "svg" : undefined}
          actionsSource={preview?.source.actionsSource}
          onPressPreview={setExpandedFile}
        />
      );
    }
    if (props.captured || media === null || media.access === "unavailable") {
      return <ThreadMarkdownImageUnavailable alt={image.alt} />;
    }
    if (media.kind === "video") {
      return preview?.kind === "video" ? (
        <ThreadMarkdownVideo source={preview.source} thumbnailVisible />
      ) : (
        <ThreadMarkdownImageUnavailable alt={image.alt} />
      );
    }
    return (
      <ThreadMarkdownImage
        environmentId={props.environmentId}
        resource={media.resource}
        alt={image.alt}
        srcFragment={media.srcFragment}
        actionsSource={preview?.source.actionsSource}
        onPressPreview={setExpandedFile}
      />
    );
  };
  const styles = useMarkdownPreviewStyles();
  const resolveImageSource = useMarkdownImageSource({
    environmentId: props.environmentId,
    threadId: props.threadId,
    workspaceRoot: markdownDirectory,
    captured: props.captured,
  });
  const openMedia = (href: string, imageEmbed = false) => {
    const media = resolvePreview(href, imageEmbed);
    if (!media || media.kind === "file") {
      const fileLink = resolveMarkdownLinkPresentation(href);
      if (props.captured || fileLink.kind !== "file") return false;
      const target = resolveMarkdownFileLinkPath(
        props.cwd,
        markdownDirectory,
        fileLink.path,
        appAtomRegistry.get(serverEnvironment.configValueAtom(props.environmentId))?.homeDirectory,
      );
      if (target === null) return false;
      const params = {
        environmentId: String(props.environmentId),
        path: fileRoutePathSegments(target),
        ...(fileLink.line ? { line: String(fileLink.line) } : {}),
      };
      if (props.threadId) {
        navigation.navigate("ThreadFile", { ...params, threadId: String(props.threadId) });
      } else {
        navigation.dispatch(StackActions.push("NewTaskFile", { ...params, cwd: props.cwd }));
      }
      return true;
    }
    if (media.kind === "video") setExpandedVideo(media.source);
    else setExpandedFile(media.source);
    return true;
  };
  const onImagePress = (href: string) => {
    openMedia(href, true);
  };
  const onLinkPress = (href: string) => {
    if (openMedia(href)) return;
    // Safari would open the phone's own localhost, so these open through the environment's tunnel.
    const config = appAtomRegistry.get(serverEnvironment.configValueAtom(props.environmentId));
    const tunnelOff = config !== null && !allowsPreviewTunnel(config);
    const deviceUrl = tunnelOff ? null : loopbackUrlForDevice(href);
    if (deviceUrl === null) {
      void tryOpenWebLink(href, "markdown-link");
      return;
    }
    const environmentId = String(props.environmentId);
    if (props.threadId === null) {
      navigation.navigate("ThreadLocalPreview", { environmentId, url: deviceUrl });
    } else {
      openLocalPreview({ environmentId, threadId: String(props.threadId) }, deviceUrl);
    }
  };

  const refreshControl = props.onRefresh ? (
    <RefreshControl refreshing={isPullRefreshing} onRefresh={() => void handlePullToRefresh()} />
  ) : undefined;
  const renderMarkdown = (markdown: string) => (
    <SelectableMarkdownText
      markdown={markdown}
      {...(props.captured
        ? {}
        : { appLinkContext: { environmentId: props.environmentId, cwd: markdownDirectory } })}
      fileEmbedLabel={(href) => markdownFileEmbedLabel(href, mediaContext, false)}
      onLinkPress={onLinkPress}
      renderImage={renderImage}
      resolveImageSource={resolveImageSource}
      onImagePress={onImagePress}
      textStyle={styles.nativeTextStyle}
    />
  );
  const modals = (
    <>
      <FilePreviewModal source={expandedFile} onRequestClose={() => setExpandedFile(null)} />
      <VideoPreviewModal source={expandedVideo} onRequestClose={() => setExpandedVideo(null)} />
    </>
  );

  // Only pieces near the viewport mount, so only they pay for the JS rewrites and native parse.
  const { pieces, definitions, tooLarge } = useMarkdownSplit(
    maskMarkdownFrontmatter(props.markdown),
  );
  if (tooLarge) {
    return (
      <SourceFileSurface
        contents={props.markdown}
        path={props.relativePath}
        onRefresh={props.onRefresh}
      />
    );
  }
  return (
    <View className="flex-1 bg-sheet">
      <LegendList
        renderScrollComponent={NativeScrollView}
        contentInsetAdjustmentBehavior="automatic"
        refreshControl={refreshControl}
        data={pieces}
        extraData={definitions}
        keyExtractor={(_piece, index) => String(index)}
        estimatedItemSize={
          (styles.nativeTextStyle.lineHeight *
            pieces.reduce((lines, piece) => lines + piece.lines, 0)) /
          pieces.length
        }
        recycleItems={false}
        contentContainerStyle={{
          paddingHorizontal: 18,
          paddingTop: 18,
          paddingBottom: 18 + bottomInset,
        }}
        ItemSeparatorComponent={PieceSeparator}
        renderItem={({ item }) => (
          <View className="mx-auto w-full max-w-[760px]">
            {renderMarkdown(withMarkdownDefinitions(item.text, definitions))}
          </View>
        )}
      />
      {modals}
    </View>
  );
}

function PieceSeparator() {
  return <View className="h-5" />;
}
