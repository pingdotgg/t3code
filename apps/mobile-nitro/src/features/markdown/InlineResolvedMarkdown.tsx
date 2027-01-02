import { hrefsBySignedUrl } from "@t3tools/client-runtime/markdown-images";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useImageAssetUrlState } from "../../state/assets.ts";
import { Markdown, type MarkdownProps } from "./Markdown.tsx";
import { type MarkdownImage, rewriteInlineMarkdownImageUrls } from "./markdownDocument.ts";

/** Resolves one inline/nested host image URL inside a list, blockquote, or table for T3MarkdownView. */
function InlineImageAssetResolver(props: {
  readonly environmentId: EnvironmentId;
  readonly href: string;
  readonly resource: AssetResource;
  readonly srcFragment: string;
  readonly onResolved: (href: string, signedUrl: string | null) => void;
}) {
  const state = useImageAssetUrlState(props.environmentId, props.resource);
  const signedUrl = state._tag === "Success" ? state.url + props.srcFragment : null;
  const { href, onResolved } = props;
  useEffect(() => {
    onResolved(href, signedUrl);
  }, [href, onResolved, signedUrl]);
  return null;
}

export interface InlineAssetEntry {
  readonly href: string;
  readonly resource: AssetResource;
  readonly srcFragment: string;
}

/** Draws inline images by their signed URLs, while callbacks get the URLs the text was written with. */
export function InlineResolvedMarkdown({
  environmentId,
  inlineAssets,
  ...props
}: MarkdownProps & {
  readonly environmentId: EnvironmentId;
  readonly inlineAssets: ReadonlyArray<InlineAssetEntry>;
}) {
  const [signedByHref, setSignedByHref] = useState<ReadonlyMap<string, string>>(() => new Map());
  const onResolved = useCallback((href: string, signedUrl: string | null) => {
    setSignedByHref((prev) => {
      if (signedUrl === null) {
        if (!prev.has(href)) return prev;
        const next = new Map(prev);
        next.delete(href);
        return next;
      }
      if (prev.get(href) === signedUrl) return prev;
      const next = new Map(prev);
      next.set(href, signedUrl);
      return next;
    });
  }, []);

  const rewrittenText = useMemo(
    () => rewriteInlineMarkdownImageUrls(props.text, signedByHref),
    [props.text, signedByHref],
  );
  const hrefBySigned = useMemo(() => hrefsBySignedUrl(signedByHref), [signedByHref]);
  const { onImagePress, renderImage } = props;
  const pressWritten = useCallback(
    (url: string) => onImagePress?.(hrefBySigned.get(url) ?? url),
    [onImagePress, hrefBySigned],
  );
  const renderWritten = useCallback(
    (image: MarkdownImage, index: number) =>
      renderImage?.({ ...image, url: hrefBySigned.get(image.url) ?? image.url }, index),
    [renderImage, hrefBySigned],
  );

  return (
    <>
      {inlineAssets.map((entry) => (
        <InlineImageAssetResolver
          key={entry.href}
          environmentId={environmentId}
          href={entry.href}
          resource={entry.resource}
          srcFragment={entry.srcFragment}
          onResolved={onResolved}
        />
      ))}
      <Markdown
        {...props}
        text={rewrittenText}
        {...(onImagePress ? { onImagePress: pressWritten } : {})}
        {...(renderImage ? { renderImage: renderWritten } : {})}
      />
    </>
  );
}
