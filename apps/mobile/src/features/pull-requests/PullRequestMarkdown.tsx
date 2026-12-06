import { splitPullRequestBody } from "@t3tools/client-runtime/pull-request-markdown";
import type { ReactNode } from "react";
import { View } from "react-native";
import { useProject } from "../../state/entities";
import { pullRequestTarget, type PullRequestParams } from "./usePullRequestDiff";
import {
  PullRequestMedia,
  PullRequestMediaContext,
  usePullRequestMediaUrl,
} from "./PullRequestMedia";
import { videoMimeType } from "@t3tools/shared/video";
import { createContext, useContext, useCallback, useMemo, useState } from "react";
import { githubMarkdownLinks } from "@t3tools/shared/githubMarkdownLinks";

import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import {
  SelectableMarkdownText,
  type MarkdownImageRenderer,
  type MarkdownImageSourceResolver,
} from "../../native/SelectableMarkdownText";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { markdownImageSources } from "../../lib/markdownImageSources";
import { FilePreviewGallery, useFilePreviewGallery } from "../../components/FilePreviewGallery";
import { pullRequestImageSource } from "./pullRequestMediaSource";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { githubMediaFetchUrl } from "@t3tools/shared/githubMedia";
import { assetEnvironment } from "../../state/assets";
import { useEnvironmentPresentation } from "../../state/presentation";
import { usePreparedConnection } from "../../state/session";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import * as Option from "effect/Option";
import {
  FilePreviewModal,
  type FilePreviewSource,
  type FilePreviewItem,
} from "../../components/FilePreviewModal";
import { ThreadMarkdownImageView } from "../threads/ThreadMarkdownImage";

const RepositoryContext = createContext<string | null>(null);

export function PullRequestMarkdownRepository(props: {
  readonly value: string | null;
  readonly params: PullRequestParams;
  readonly children: ReactNode;
}) {
  const target = pullRequestTarget(props.params);
  const project = useProject({
    environmentId: target.environmentId,
    projectId: target.input.projectId,
  });
  const cwd = project?.workspaceRoot;
  const media = useMemo(
    () => (cwd ? { environmentId: target.environmentId, cwd } : null),
    [target.environmentId, cwd],
  );
  return (
    <RepositoryContext value={props.value}>
      <PullRequestMediaContext value={media}>{props.children}</PullRequestMediaContext>
    </RepositoryContext>
  );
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
  readonly imageGroupMarkdown?: string;
}) {
  const segments = useMemo(() => splitPullRequestBody(props.markdown), [props.markdown]);
  return (
    <View style={{ gap: 12 }}>
      {segments.map((segment) =>
        segment.kind === "markdown" ? (
          <PullRequestMarkdownContent
            key={segment.id}
            markdown={segment.text}
            imageGroupMarkdown={props.imageGroupMarkdown ?? props.markdown}
          />
        ) : (
          <PullRequestMedia key={segment.id} url={segment.url} kind={segment.media} />
        ),
      )}
    </View>
  );
}

function PullRequestMarkdownContent(props: {
  readonly markdown: string;
  readonly imageGroupMarkdown?: string;
}) {
  const repositoryUrl = useContext(RepositoryContext);
  const mediaContext = useContext(PullRequestMediaContext);
  const markdown = useMemo(
    () => githubMarkdownLinks(props.markdown, repositoryUrl),
    [props.markdown, repositoryUrl],
  );
  const openPullRequest = useOpenPullRequest();
  const openLink = useCallback(
    (href: string) => {
      void openPullRequest(href);
    },
    [openPullRequest],
  );
  const gallery = useMemo<FilePreviewItem[]>(
    () =>
      markdownImageSources(props.imageGroupMarkdown ?? props.markdown)
        .filter(
          (uri) =>
            /^https?:\/\//i.test(uri) &&
            videoMimeType({ name: uri.split(/[?#]/)[0] ?? uri, mimeType: "" }) === null,
        )
        .map((uri) => pullRequestImageSource(uri, mediaContext)),
    [props.markdown, props.imageGroupMarkdown, mediaContext],
  );
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  const renderImage = useCallback<MarkdownImageRenderer>(
    (image) => <MarkdownImage href={image.href} alt={image.alt} onPreview={setPreview} />,
    [],
  );
  const connection = usePreparedConnection(mediaContext?.environmentId ?? null);
  const environment = useEnvironmentPresentation(mediaContext?.environmentId ?? null);
  const connectionPhase = environment.presentation?.connection.phase;
  const httpBaseUrl = Option.isSome(connection) ? connection.value.httpBaseUrl : null;
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, { reportFailure: false });
  const resolveImageSource = useCallback<MarkdownImageSourceResolver>(
    async (image) => {
      if (!/^https?:\/\//i.test(image.href)) {
        throw new Error("Pull request image is unavailable");
      }
      const fetchUrl = githubMediaFetchUrl(image.href);
      if (!fetchUrl) return null;
      if (
        !mediaContext ||
        httpBaseUrl === null ||
        connectionPhase === "offline" ||
        connectionPhase === "error" ||
        connectionPhase === "unsupported" ||
        connectionPhase === "reconnecting"
      ) {
        throw new Error("Pull request image is unavailable");
      }
      const result = await createUrl({
        environmentId: mediaContext.environmentId,
        input: { resource: { _tag: "github-media", cwd: mediaContext.cwd, url: fetchUrl } },
      });
      if (result._tag !== "Success") throw new Error("Could not authorize pull request image");
      const uri = resolveAssetUrl(httpBaseUrl, result.value.relativeUrl);
      if (uri === null) throw new Error("Pull request image URL is invalid");
      return { uri };
    },
    [connectionPhase, createUrl, httpBaseUrl, mediaContext],
  );
  const styles = useMarkdownPreviewStyles();
  return (
    <FilePreviewGallery value={gallery}>
      <SelectableMarkdownText
        markdown={markdown}
        textStyle={styles.nativeTextStyle}
        onLinkPress={openLink}
        renderImage={renderImage}
        resolveImageSource={resolveImageSource}
        onImagePress={(href) => setPreview(pullRequestImageSource(href, mediaContext))}
      />
      <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
    </FilePreviewGallery>
  );
}
