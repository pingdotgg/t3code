import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useClientSettings } from "~/hooks/useSettings";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  cachedTeamRelayImagePreview,
  loadTeamRelayImagePreview,
} from "../teamRelayImagePreview.logic";
import { expandGithubEmojiAliases } from "@t3tools/client-runtime/pull-request-markdown";
import { pingEmojiIn } from "@t3tools/client-runtime/state/ping-emoji";
import type { PingEmoji } from "@t3tools/contracts/pingAdmin";
import type { Element, ElementContent, Root } from "hast";
import {
  createContext,
  useContext,
  useLayoutEffect,
  useEffectEvent,
  useState,
  type ComponentProps,
} from "react";
import { wordsHast } from "~/markdown/wordsHast";
import ChatMarkdown from "../../ChatMarkdown";
import { transformMarkdownUrls } from "../../chat/markdownRenderer";
import { markdownUrlTransform } from "../../chat/markdownUrlTransform";
import { TeamRelayPeopleProvider } from "../TeamRelayProfile";
import type { TeamRelayImagePreviewSource } from "../TeamRelayAttachments";

export function usePingImagePreviews(environmentId: EnvironmentId) {
  // Previews use their own runner: a failed one falls back to the card, with no error banner.
  const previewDownload = useAtomCommand(teamRelayEnvironment.chatAction, {
    label: "Messaging image preview",
    reportFailure: false,
  });
  const imagePreviews: TeamRelayImagePreviewSource = {
    cached: (attachment) => cachedTeamRelayImagePreview(`${environmentId}:${attachment.sha256}`),
    load: (attachment) =>
      loadTeamRelayImagePreview(
        `${environmentId}:${attachment.sha256}`,
        attachment,
        async ({ sha256 }) => {
          const result = await previewDownload({
            environmentId,
            input: { _tag: "download", sha256 },
          });
          return result._tag === "Success" ? (result.value.file ?? null) : null;
        },
      ),
  };

  return imagePreviews;
}

const empty: ReadonlyArray<PingEmoji> = [];
const Images = createContext<{
  catalog: ReadonlyMap<string, PingEmoji>;
  source?: TeamRelayImagePreviewSource;
}>({ catalog: new Map() });
export function PingEmojiCatalog({
  emoji,
  source,
  children,
}: {
  emoji: ReadonlyArray<PingEmoji>;
  source: TeamRelayImagePreviewSource;
  children: React.ReactNode;
}) {
  const catalog = new Map(emoji.map((item) => [item.name, item]));
  return <Images value={{ catalog, source }}>{children}</Images>;
}
export function PingEmojiProvider({
  source,
  ...props
}: ComponentProps<typeof TeamRelayPeopleProvider> & { source: TeamRelayImagePreviewSource }) {
  return (
    <PingEmojiCatalog emoji={props.overview.emoji ?? empty} source={source}>
      <TeamRelayPeopleProvider {...props} />
    </PingEmojiCatalog>
  );
}
export const usePingEmoji = () => Array.from(useContext(Images).catalog.values());

/** Only use verified Blossom bytes. Ignore URLs embedded in someone else's message. */
function useImages(text: string) {
  const { catalog, source } = useContext(Images);
  const items = pingEmojiIn(text, catalog);
  const [urls, setUrls] = useState<ReadonlyMap<string, string>>(new Map());
  const byHash = new Map(items.map((item) => [item.sha256, item]));
  const key = [...byHash.keys()].join(",");
  const load = useEffectEvent((hashes: string) => {
    if (!source || !hashes) return;
    let live = true;
    const created = new Map<string, string>();
    const pending: Promise<void>[] = [];
    for (const hash of hashes.split(",")) {
      const item = byHash.get(hash);
      if (!item) continue;
      const attachment = { ...item, size: 1 };
      const cached = source.cached(attachment);
      if (cached) created.set(hash, URL.createObjectURL(cached.blob));
      if (cached === undefined)
        pending.push(
          source.load(attachment).then((preview) => {
            if (live && preview) created.set(hash, URL.createObjectURL(preview.blob));
          }),
        );
    }
    if (created.size) {
      const ready = new Map(created);
      queueMicrotask(() => {
        if (live) setUrls(ready);
      });
    }
    if (pending.length)
      void Promise.all(pending).then(() => {
        if (live) setUrls(created);
      });
    return () => {
      live = false;
      for (const url of created.values()) URL.revokeObjectURL(url);
    };
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Release this row's blob URLs when its images change or it leaves the viewport.
  useLayoutEffect(() => load(key), [key]);
  return new Map(
    items.flatMap((item) => {
      // Reserve the glyph's space while the row acquires its own object URL.
      const url = urls.get(item.sha256) ?? (source?.cached({ ...item, size: 1 }) ? "" : undefined);
      return url !== undefined ? [[":" + item.name + ":", url] as const] : [];
    }),
  );
}

export function PingEmojiGlyph({ text }: { text: string }) {
  return text.startsWith(":") ? <CustomGlyph text={text} /> : text;
}

function CustomGlyph({ text }: { text: string }) {
  const src = useImages(text).get(text);
  if (src === "") return <span role="img" aria-label={text} className="inline-block size-[1em]" />;
  return src ? (
    <img alt={text} src={src} className="inline-block size-[1em] object-contain" />
  ) : (
    text
  );
}

function insertEmoji(node: Root | Element, images: ReadonlyMap<string, string>) {
  if (node.type === "element" && ["code", "pre", "svg"].includes(node.tagName)) return;
  for (let i = node.children.length - 1; i >= 0; i--) {
    const child = node.children[i]!;
    if (child.type === "element") insertEmoji(child, images);
    if (child.type !== "text" || !child.value.includes(":")) continue;
    const parts = child.value.split(/(:[a-z0-9_+-]{2,32}:)/g).map((value): ElementContent => {
      const url = images.get(value);
      return url !== undefined
        ? {
            type: "element",
            tagName: "span",
            properties: {
              role: "img",
              ariaLabel: value,
              title: value,
              className:
                "inline-block size-[1.25em] align-text-bottom bg-contain bg-center bg-no-repeat".split(
                  " ",
                ),
              ...(url ? { style: `background-image:url(${url})` } : {}),
            },
            children: [],
          }
        : { type: "text", value: expandGithubEmojiAliases(value) };
    });
    node.children.splice(i, 1, ...parts);
  }
}

export function PingMarkdown(props: ComponentProps<typeof ChatMarkdown>) {
  const { catalog } = useContext(Images);
  if (!catalog.size || !props.text.includes(":")) return <ChatMarkdown {...props} />;
  return <CustomMarkdown {...props} />;
}

function CustomMarkdown(props: ComponentProps<typeof ChatMarkdown>) {
  const images = useImages(props.text);
  const math = useClientSettings((settings) => settings.mathRenderingEnabled);
  if (!images.size) return <ChatMarkdown {...props} />;
  const tree = wordsHast(props.text, {
    math,
    breaks: true,
    escapeHtml: true,
    insights: false,
    extensions: { ...props.extensions, githubEmoji: false },
  });
  transformMarkdownUrls(tree, markdownUrlTransform, props.text);
  insertEmoji(tree, images);
  return <ChatMarkdown {...props} tree={tree} />;
}
