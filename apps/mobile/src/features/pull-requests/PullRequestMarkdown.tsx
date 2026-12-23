import {
  expandGithubEmojiAliases,
  splitPullRequestBody,
  type PullRequestBodySegment,
} from "@t3tools/client-runtime/pull-request-markdown";
import { markdownTaskMarkerOffset } from "@t3tools/shared/markdownTaskList";
import type { ReactNode } from "react";
import { View } from "react-native";
import { msg, useMessages } from "gt-react-native";
import { MarkdownDetailsFold } from "../threads/MarkdownDetailsFold";
import { useProject } from "../../state/entities";
import { pullRequestTarget, type PullRequestParams } from "./usePullRequestDiff";
import {
  PullRequestMedia,
  PullRequestMediaContext,
  usePullRequestMediaUrl,
} from "./PullRequestMedia";
import { videoMimeType } from "@t3tools/shared/video";
import { createContext, useContext, useMemo, useState } from "react";
import {
  changeRequestReferenceAutolinker,
  resolveChangeRequestMediaUrl,
  resolveRelativeArtifactLink,
  withHttpsScheme,
} from "@t3tools/client-runtime/pull-request-references";
import {
  sourceControlClients,
  type ReferenceAutolink,
} from "@t3tools/client-runtime/source-control-clients";
import { nativePullRequestMarkdown } from "./pullRequestAutolinks";

import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { markdownImageSources } from "../../lib/markdownImageSources";
import { markdownReferenceDefinitions } from "../../lib/markdownDocument";
import { FilePreviewGallery, useFilePreviewGallery } from "../../components/ui/FilePreviewGallery";
import { pullRequestImageSource } from "./pullRequestMediaSource";
import {
  FilePreviewModal,
  type FilePreviewSource,
  type FilePreviewItem,
} from "../../components/ui/FilePreviewModal";
import { ThreadMarkdownImageView } from "../threads/ThreadMarkdownImage";
import type { MarkdownImageRenderer } from "../../native/SelectableMarkdownText";
import type { SelectableMarkdownTextProps } from "../../native/SelectableMarkdownText.types";

const AutolinksContext = createContext<((text: string) => ReadonlyArray<ReferenceAutolink>) | null>(
  null,
);
const LineBreaksContext = createContext(false);
const GithubEmojiContext = createContext(false);
export const ChangeRequestContext = createContext<{
  readonly provider: string;
  readonly url: string;
} | null>(null);

export function PullRequestMarkdownRepository(props: {
  /** The change request the markdown belongs to, whose host decides what its text links. */
  readonly changeRequest: { readonly provider: string; readonly url: string } | null | undefined;
  readonly params: PullRequestParams;
  readonly children: ReactNode;
}) {
  const provider = props.changeRequest?.provider;
  const url = props.changeRequest?.url;
  const autolinks =
    provider === undefined || url === undefined
      ? null
      : changeRequestReferenceAutolinker({ provider, url });
  const host = sourceControlClients.find(provider ?? "");
  const target = pullRequestTarget(props.params);
  const project = useProject({
    environmentId: target.environmentId,
    projectId: target.input.projectId,
  });
  const cwd = project?.workspaceRoot;
  const media = cwd
    ? { environmentId: target.environmentId, cwd, repository: target.input.repository }
    : null;
  return (
    <AutolinksContext value={autolinks}>
      <GithubEmojiContext value={host?.githubEmoji ?? false}>
        <LineBreaksContext value={host?.hardLineBreaks ?? false}>
          <ChangeRequestContext
            value={provider === undefined || url === undefined ? null : { provider, url }}
          >
            <PullRequestMediaContext value={media}>{props.children}</PullRequestMediaContext>
          </ChangeRequestContext>
        </LineBreaksContext>
      </GithubEmojiContext>
    </AutolinksContext>
  );
}

export function resolvePullRequestMediaUrl(
  href: string,
  changeRequest: { readonly provider: string; readonly url: string } | null,
) {
  const url = withHttpsScheme(href);
  return changeRequest ? resolveChangeRequestMediaUrl(url, changeRequest) : url;
}

function MarkdownImage(props: {
  readonly href: string;
  readonly alt: string | null;
  readonly onPreview: (source: FilePreviewSource) => void;
}) {
  const media = usePullRequestMediaUrl(props.href);
  const context = useContext(PullRequestMediaContext);
  const withGallery = useFilePreviewGallery();
  return (
    <ThreadMarkdownImageView
      uri={media.uri}
      sourceKey={props.href}
      cacheKey={media.cacheKey}
      unavailable={media.unavailable || !/^https?:\/\//i.test(props.href)}
      alt={props.alt}
      onPressPreview={(source) =>
        props.onPreview(
          withGallery({
            ...pullRequestImageSource(props.href, context),
            name: source.name,
            sourceIdentifier: source.sourceIdentifier,
          }),
        )
      }
    />
  );
}

export function PullRequestMarkdown(props: {
  readonly markdown: string;
  readonly artifactUrl?: string;
  readonly imageGroupMarkdown?: string;
  readonly lineBreaks?: boolean;
  /**
   * `markerOffset` is into `markdown`. Returning false, or a tap that can't be traced back to
   * the source, undoes the tick the renderer already drew.
   */
  readonly onTaskListChange?: (input: {
    readonly markerOffset: number;
    readonly checked: boolean;
  }) => boolean;
}) {
  const mediaContext = useContext(PullRequestMediaContext);
  const changeRequest = useContext(ChangeRequestContext);
  const segments = useMemo(
    () =>
      splitPullRequestBody(props.markdown, markdownReferenceDefinitions, (url) =>
        resolvePullRequestMediaUrl(url, changeRequest),
      ),
    [props.markdown, changeRequest],
  );
  const [undoneTicks, setUndoneTicks] = useState(0);
  const gallery: FilePreviewItem[] = markdownImageSources(
    props.imageGroupMarkdown ?? props.markdown,
  )
    .map((href) => resolvePullRequestMediaUrl(href, changeRequest))
    .filter(
      (uri) =>
        /^https?:\/\//i.test(uri) &&
        videoMimeType({ name: uri.split(/[?#]/)[0] ?? uri, mimeType: "" }) === null,
    )
    .map((uri) => pullRequestImageSource(uri, mediaContext));
  const segmentProps = {
    gallery,
    artifactUrl: props.artifactUrl,
    lineBreaks: props.lineBreaks,
    undoneTicks,
    onTaskListChange: props.onTaskListChange,
    onTaskListUndone: () => setUndoneTicks((count) => count + 1),
  };
  return (
    <View style={{ gap: 12 }}>
      {segments.map((segment) => (
        <PullRequestBodySegmentView key={segment.id} segment={segment} {...segmentProps} />
      ))}
    </View>
  );
}

function PullRequestBodySegmentView(props: {
  readonly segment: PullRequestBodySegment;
  readonly artifactUrl: string | undefined;
  readonly gallery: FilePreviewItem[];
  readonly lineBreaks: boolean | undefined;
  readonly undoneTicks: number;
  readonly onTaskListChange:
    | ((input: { readonly markerOffset: number; readonly checked: boolean }) => boolean)
    | undefined;
  readonly onTaskListUndone: () => void;
}) {
  const { segment, onTaskListChange } = props;
  const autolinks = useContext(AutolinksContext);
  const githubEmoji = useContext(GithubEmojiContext);
  const m = useMessages();
  if (segment.kind === "details") {
    return (
      <MarkdownDetailsFold
        initiallyOpen={segment.open}
        summary={
          segment.summary === undefined
            ? m(msg({ context: "fallback summary of a collapsed section" })`Details`)
            : githubEmoji
              ? expandGithubEmojiAliases(segment.summary)
              : segment.summary
        }
      >
        {segment.segments.map((child) => (
          <PullRequestBodySegmentView key={child.id} {...props} segment={child} />
        ))}
      </MarkdownDetailsFold>
    );
  }
  if (segment.kind === "markdown") {
    const prose = nativePullRequestMarkdown(segment.text, autolinks, githubEmoji);
    return (
      <PullRequestMarkdownContent
        key={props.undoneTicks}
        markdown={prose.markdown}
        artifactUrl={props.artifactUrl}
        gallery={props.gallery}
        lineBreaks={props.lineBreaks}
        onTaskListItemPress={
          onTaskListChange
            ? (event) => {
                const offset = markdownTaskMarkerOffset(
                  prose.markdown,
                  event.index,
                  event.text,
                  event.checked,
                );
                const kept =
                  offset !== null &&
                  onTaskListChange({
                    markerOffset: segment.sourceOffset + prose.sourceOffset(offset),
                    checked: event.checked,
                  });
                if (!kept) props.onTaskListUndone();
              }
            : undefined
        }
      />
    );
  }
  if (segment.kind === "attachment") {
    return (
      <PullRequestMedia
        key={segment.url}
        url={segment.url}
        kind={segment.media}
        {...(segment.label ? { caption: segment.label } : {})}
      />
    );
  }
  return (
    <View style={{ gap: 12 }}>
      {segment.rows.map((cells, rowIndex) => (
        // oxlint-disable-next-line react/no-array-index-key -- rows have no identity besides position
        <View key={rowIndex} style={{ flexDirection: "row", gap: 12 }}>
          {cells.map((cell, cellIndex) => (
            // oxlint-disable-next-line react/no-array-index-key -- cells have no identity besides position
            <View key={cellIndex} style={{ flex: 1, minWidth: 0, gap: 12 }}>
              {cell.segments.map((cellSegment) => (
                <PullRequestBodySegmentView key={cellSegment.id} {...props} segment={cellSegment} />
              ))}
            </View>
          ))}
        </View>
      ))}
    </View>
  );
}

function PullRequestMarkdownContent(props: {
  readonly markdown: string;
  readonly artifactUrl: string | undefined;
  readonly gallery: FilePreviewItem[];
  readonly lineBreaks: boolean | undefined;
  readonly onTaskListItemPress?: SelectableMarkdownTextProps["onTaskListItemPress"];
}) {
  const hostLineBreaks = useContext(LineBreaksContext);
  const mediaContext = useContext(PullRequestMediaContext);
  const changeRequest = useContext(ChangeRequestContext);
  const resolveMediaUrl = (href: string) => resolvePullRequestMediaUrl(href, changeRequest);
  const openPullRequest = useOpenPullRequest();
  const openLink = (href: string) => {
    const link = resolveRelativeArtifactLink(href, props.artifactUrl);
    if (link) void tryOpenWebLink(link, "pull-request");
    else void openPullRequest(resolveMediaUrl(href));
  };
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  const renderImage: MarkdownImageRenderer = (image) => (
    <MarkdownImage href={resolveMediaUrl(image.href)} alt={image.alt} onPreview={setPreview} />
  );
  const styles = useMarkdownPreviewStyles();
  return (
    <FilePreviewGallery value={props.gallery}>
      <SelectableMarkdownText
        markdown={props.markdown}
        localFileLinks={false}
        preserveSoftBreaks={props.lineBreaks ?? hostLineBreaks}
        textStyle={styles.nativeTextStyle}
        onLinkPress={openLink}
        renderImage={renderImage}
        onImagePress={(href) =>
          setPreview(pullRequestImageSource(resolveMediaUrl(href), mediaContext))
        }
        onTaskListItemPress={props.onTaskListItemPress}
      />
      <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
    </FilePreviewGallery>
  );
}
