import type * as View from "effect/ui/View";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Query from "effect/ui/Query";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { markdownImageSourceFragment } from "@t3tools/client-runtime/markdown-images";
import {
  splitPullRequestBody,
  type PullRequestBodySegment,
} from "@t3tools/client-runtime/pull-request-markdown";
import {
  changeRequestMediaHost,
  sourceControlClients,
} from "@t3tools/client-runtime/source-control-clients";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { SOURCE_CONTROL_MEDIA_ASSET } from "@t3tools/contracts/assets";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { markdownImageSource } from "../../lib/markdown/images.ts";
import { WordsMarkdown } from "../../lib/wordsMarkdown.ts";
import { environmentRouter } from "../../queries/environment.ts";
import { ThreadApi } from "../../services/ThreadApi.ts";
import type { ImageLightbox } from "../../ui/ImageLightbox.ts";
import { Icons } from "../Icons.ts";
import { MediaVideoPlayer } from "../media/MediaVideoPlayer.ts";

// apps/web PullRequestMarkdown: a change request body split by client-runtime, its standalone
// media lifted out as players, and one `data-image-gallery` scope so the lightbox steps through
// every image of the body, whichever segment drew it.

type ChangeRequest = { readonly provider: string; readonly url: string };

/**
 * The first definition of each reference label, one per line, so a segment drawn on its own still
 * resolves `[text][label]`. apps/web finds them with its parser; a line scan covers the
 * definitions GitHub bodies hold.
 */
const DEFINITION_PATTERN =
  /^ {0,3}(?:> ?)*\[((?:[^\\[\]^]|\\.)(?:[^\\[\]]|\\.){0,998})\]:[ \t]*(\S.*?)\s*$/u;
export const findReferenceDefinitions = (body: string): ReadonlyArray<string> => {
  const seen = new Set<string>();
  const definitions: string[] = [];
  for (const line of body.split(/\r\n|\n|\r/u)) {
    const match = DEFINITION_PATTERN.exec(line);
    if (match === null) continue;
    const key = match[1]!.replace(/\s+/gu, " ").trim().toLowerCase();
    if (key === "" || seen.has(key)) continue;
    seen.add(key);
    definitions.push(`[${match[1]}]: ${match[2]}`);
  }
  return definitions;
};

// Footnotes number across the whole body; split, a segment (or a media table's cell) would cite
// notes another one defines.
const FOOTNOTE_DEFINITION_PATTERN = /\[\^[^\]\s]+\]:/u;

const SEGMENT_CACHE_MAX = 64;
const segmentCache = new Map<string, ReadonlyArray<PullRequestBodySegment>>();

/** client-runtime's split, kept per body, since the panel redraws far more often than it reads. */
export const pullRequestBodySegments = (
  body: string,
  mediaHost?: string,
): ReadonlyArray<PullRequestBodySegment> => {
  const cacheKey = mediaHost === undefined ? body : `${mediaHost}\n${body}`;
  const cached = segmentCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const split = splitPullRequestBody(body, findReferenceDefinitions, undefined, mediaHost);
  const segments: ReadonlyArray<PullRequestBodySegment> =
    (split.length > 1 || split[0]?.kind === "table") && FOOTNOTE_DEFINITION_PATTERN.test(body)
      ? [{ id: "markdown:0", kind: "markdown", text: body.trim(), sourceOffset: 0 }]
      : split;
  if (segmentCache.size >= SEGMENT_CACHE_MAX) {
    const oldest = segmentCache.keys().next();
    if (oldest.done !== true) segmentCache.delete(oldest.value);
  }
  segmentCache.set(cacheKey, segments);
  return segments;
};

const MediaKind = Schema.Literals(["image", "video"]);

/**
 * apps/web PullRequestHostMedia's asset: media a host serves only with a credential, through the
 * URL the environment mints for it. `probe` asks the bytes whether an opaque upload is an image
 * or a video. Unminted, the host's own URL is shown and nothing is probed, as apps/web does.
 */
export class ResolvePullRequestMedia extends Query.Service<ResolvePullRequestMedia>()(
  "pullRequest/ResolveMedia",
  {
    args: {
      environmentId: EnvironmentId,
      cwd: Schema.String,
      fetchUrl: Schema.String,
      repository: Schema.NullOr(Schema.String),
      /** A self-hosted forge's host, which its media URLs alone cannot be matched to. */
      host: Schema.NullOr(Schema.String),
      probe: Schema.Boolean,
    },
    success: Schema.Struct({ src: Schema.String, kind: Schema.NullOr(MediaKind) }),
    // Minted URLs are short-lived.
    staleTime: "1 minute",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ThreadApi>();
      const client = yield* HttpClient.HttpClient;
      const probeKind = (src: string) =>
        client.get(src, { headers: { Range: "bytes=0-0" } }).pipe(
          Effect.map((response) => {
            if (response.status < 200 || response.status >= 300) return null;
            const type = response.headers["content-type"]?.trim().toLowerCase();
            return type?.startsWith("image/") === true
              ? ("image" as const)
              : type?.startsWith("video/") === true
                ? ("video" as const)
                : null;
          }),
          Effect.orElseSucceed(() => null),
        );
      return ({ environmentId, cwd, fetchUrl, repository, host, probe }) =>
        route
          .effect(
            environmentId,
            Effect.flatMap(ThreadApi, (api) =>
              api.absoluteAssetUrl({
                _tag: SOURCE_CONTROL_MEDIA_ASSET,
                cwd,
                url: fetchUrl,
                ...(repository === null ? {} : { repository }),
                ...(host === null ? {} : { host }),
              }),
            ),
          )
          .pipe(
            Effect.option,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.succeed({ src: fetchUrl, kind: null }),
                onSome: (src) =>
                  probe
                    ? Effect.map(probeKind(src), (kind) => ({ src, kind }))
                    : Effect.succeed({ src, kind: null }),
              }),
            ),
          );
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer));
}

/** apps/web's refreshAssetUrl: Retry on a failed video mints its URL again. */
export class RefreshPullRequestMedia extends Command.Service<RefreshPullRequestMedia>()(
  "pullRequest/RefreshMedia",
  { args: ResolvePullRequestMedia.args, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.succeed((args) =>
      ResolvePullRequestMedia.invalidate(args).pipe(Effect.as(Component.noop)),
    ),
  );
}

/** apps/web's PR players: full width, framed like the body's images. */
const playerProps = (src: string | null, url: string, label: string) => ({
  src,
  label,
  originalUrl: url,
  className: "w-full",
  videoClassName: "rounded-lg border border-border/60",
});

/** apps/web PullRequestAttachmentLink: media that cannot show here, as a link to its host. */
const AttachmentLink = <Msg>(
  h: Html.H<Msg>,
  m: M,
  url: string,
  label: string | null,
  mediaHost: string | undefined,
) => {
  const host = sourceControlClients.mediaUrl(url, mediaHost)?.definition.label ?? safeHostname(url);
  return h.a
    .attr("href", url)
    .attr("rel", "noreferrer noopener")
    .attr("target", "_blank")
    .class(
      "flex items-center gap-2 rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-sm hover:bg-muted/60",
    )
    .children(
      h.span
        .attr("aria-hidden", "true")
        .class("shrink-0 text-muted-foreground")
        .children(Icons.paperclip(h, 14)),
      h.span
        .class("min-w-0 flex-1 truncate")
        .children(label ?? m(msg`Open attachment on ${{ host }}`)),
      h.span
        .attr("aria-hidden", "true")
        .class("shrink-0 text-muted-foreground")
        .children(Icons.externalLink(h, 12)),
    );
};

const safeHostname = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
};

const MarkdownBlock = <Msg>(
  h: Html.H<Msg>,
  key: string,
  markdown: string,
  theme: "dark" | "light",
  changeRequest: ChangeRequest,
  gallery = false,
) =>
  WordsMarkdown(h, {
    key: `${key}:${theme}`,
    props: {
      markdown,
      theme,
      className: "t3-words-markdown t3-chat-markdown w-full min-w-0 [word-break:break-word]",
      changeRequest,
      gallery,
      // apps/web PullRequestDetailPanel: hosts that render hard line breaks.
      lineBreaks: sourceControlClients.find(changeRequest.provider)?.hardLineBreaks ?? false,
    },
  });

const PullRequestHostMediaProps = Schema.Struct({
  environmentId: EnvironmentId,
  cwd: Schema.String,
  url: Schema.String,
  fetchUrl: Schema.String,
  repository: Schema.NullOr(Schema.String),
  mediaHost: Schema.NullOr(Schema.String),
  label: Schema.NullOr(Schema.String),
  /** An opaque upload, which shows as an image or a video once its bytes say which. */
  probe: Schema.Boolean,
  theme: Schema.Literals(["dark", "light"]),
  changeRequest: Schema.Struct({ provider: Schema.String, url: Schema.String }),
});

const PullRequestHostMediaMessage = UiSchema.TaggedEnum({ RetriedVideo: {} });

const hostMediaArgs = (props: typeof PullRequestHostMediaProps.Type) => ({
  environmentId: props.environmentId,
  cwd: props.cwd,
  fetchUrl: props.fetchUrl,
  repository: props.repository,
  host: props.mediaHost,
  probe: props.probe,
});

/** apps/web PullRequestHostMedia: a host's credentialed media, through a minted asset URL. */
export const PullRequestHostMediaNoDeps = Html.component({
  name: "PullRequestHostMedia",
  props: PullRequestHostMediaProps,
  model: Schema.Struct({}),
  message: PullRequestHostMediaMessage,
  reads: { i18n: I18n },
  queries: {
    media: {
      query: ResolvePullRequestMedia,
      args: ({ props }) => hostMediaArgs(props),
      restore: false,
    },
  },
  restore: false,
}).make({
  init: () => ({}),
  update: {
    RetriedVideo: ($) => $.run(RefreshPullRequestMedia.make(hostMediaArgs($.props))),
  },
  view: (h) => {
    const props = h.props;
    const m = messagesFor(h.reads.i18n.locale);
    const resolved = Option.getOrNull(AsyncResult.value(h.queries.media));
    const fallback = AttachmentLink(h, m, props.url, props.label, props.mediaHost ?? undefined);
    const label = props.label ?? m(msg("Pull request video"));
    const player = (src: string | null) =>
      MediaVideoPlayer(h, {
        key: "player",
        props: { ...playerProps(src, props.url, label), retryable: true },
        onEmit: () => PullRequestHostMediaMessage.RetriedVideo(),
      });
    if (resolved === null) return props.probe ? fallback : player(null);
    const src = resolved.src + markdownImageSourceFragment(props.url);
    if (props.probe && resolved.kind === null) return fallback;
    if (resolved.kind === "image") {
      // Drawn as Markdown, so it opens the body's gallery like every other image in it.
      return MarkdownBlock(
        h,
        `media:${props.url}`,
        markdownImageSource(props.label ?? "", src),
        props.theme,
        props.changeRequest,
      );
    }
    return player(src);
  },
});

export const PullRequestHostMedia = PullRequestHostMediaNoDeps.pipe(
  Component.provide(Layer.mergeAll(ResolvePullRequestMedia.layer, RefreshPullRequestMedia.layer)),
);

type SegmentRequirements =
  | Component.Requirements<typeof PullRequestHostMedia>
  | Component.Requirements<typeof MediaVideoPlayer>
  | ImageLightbox
  | Scope.Scope;

interface SegmentContext {
  readonly key: string;
  readonly theme: "dark" | "light";
  readonly changeRequest: ChangeRequest;
  /** The change request's host, which names a self-hosted forge's media hosts. */
  readonly mediaHost: string | undefined;
  /** Where host media is minted; without it, credentialed media shows as links. */
  readonly host: {
    readonly environmentId: EnvironmentId;
    readonly cwd: string;
    readonly repository: string | null;
  } | null;
  readonly m: M;
}

function SegmentView<Msg>(
  h: Html.H<Msg>,
  segment: PullRequestBodySegment,
  context: SegmentContext,
): View.Content<Msg, SegmentRequirements> {
  const key = `${context.key}:${segment.id}`;
  if (segment.kind === "markdown") {
    return MarkdownBlock(h, key, segment.text, context.theme, context.changeRequest);
  }
  if (segment.kind === "table") {
    return h.div
      .key(key)
      .class("space-y-3")
      .children(
        segment.rows.map((cells, rowIndex) =>
          h.div
            .key(`${key}:${rowIndex}`)
            .class("grid gap-3")
            .style({ gridTemplateColumns: `repeat(${cells.length}, minmax(0, 1fr))` })
            .children(
              cells.map((cell, cellIndex) =>
                h.div
                  .key(`${key}:${rowIndex}:${cellIndex}`)
                  .class(cell.header ? "min-w-0 space-y-3 font-medium" : "min-w-0 space-y-3")
                  .children(
                    cell.segments.map((inner) =>
                      SegmentView(h, inner, {
                        ...context,
                        key: `${key}:${rowIndex}:${cellIndex}`,
                      }),
                    ),
                  ),
              ),
            ),
        ),
      );
  }
  const label = segment.label ?? null;
  if (segment.media === "image") {
    return MarkdownBlock(
      h,
      key,
      markdownImageSource(label ?? "", segment.url),
      context.theme,
      context.changeRequest,
    );
  }
  const hostMedia = sourceControlClients.mediaUrl(segment.url, context.mediaHost);
  if (hostMedia !== null) {
    return context.host === null
      ? AttachmentLink(h, context.m, segment.url, label, context.mediaHost).key(key)
      : PullRequestHostMedia(h, {
          key: `${key}:${segment.url}`,
          props: {
            environmentId: context.host.environmentId,
            cwd: context.host.cwd,
            url: segment.url,
            fetchUrl: hostMedia.fetchUrl,
            repository: context.host.repository,
            mediaHost: context.mediaHost ?? null,
            label,
            probe: segment.media === "unknown",
            theme: context.theme,
            changeRequest: context.changeRequest,
          },
        });
  }
  if (segment.media === "unknown")
    return AttachmentLink(h, context.m, segment.url, label, context.mediaHost).key(key);
  return MediaVideoPlayer(h, {
    key: `${key}:${segment.url}`,
    props: playerProps(segment.url, segment.url, label ?? context.m(msg("Pull request video"))),
  });
}

/**
 * apps/web PullRequestMarkdown: the body's segments in one gallery scope. `detail` is the change
 * request; with an environment its host's credentialed media load through minted asset URLs.
 */
export function PullRequestMarkdown<Msg>(
  h: Html.H<Msg>,
  input: {
    readonly key: string;
    readonly markdown: string;
    readonly theme: "dark" | "light";
    readonly detail: ChangeRequest & {
      readonly repository?: string | undefined;
      readonly workspaceRoot?: string | undefined;
    };
    readonly environmentId?: EnvironmentId | undefined;
    readonly m: M;
  },
) {
  const { detail } = input;
  const changeRequest = { provider: detail.provider, url: detail.url };
  const mediaHost = changeRequestMediaHost(changeRequest);
  const segments = pullRequestBodySegments(input.markdown, mediaHost);
  const only = segments[0];
  // A body with nothing lifted draws as one document, as before.
  if (segments.length === 1 && only?.kind === "markdown" && only.text === input.markdown.trim()) {
    return MarkdownBlock(h, input.key, input.markdown, input.theme, changeRequest, true);
  }
  const context: SegmentContext = {
    key: input.key,
    theme: input.theme,
    changeRequest,
    mediaHost,
    host:
      input.environmentId !== undefined && detail.workspaceRoot !== undefined
        ? {
            environmentId: input.environmentId,
            cwd: detail.workspaceRoot,
            repository: detail.repository ?? null,
          }
        : null,
    m: input.m,
  };
  return h.div
    .key(`${input.key}:gallery`)
    .attr("data-image-gallery", "")
    .class(
      "w-full min-w-0 space-y-3 [&_[data-markdown-details]]:border-0 [&_[data-markdown-details-summary]]:text-foreground/80",
    )
    .children(segments.map((segment) => SegmentView(h, segment, context)));
}
