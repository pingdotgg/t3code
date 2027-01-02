import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useImageAssetUrlState } from "../../state/assets.ts";
import { Markdown, type MarkdownProps } from "./Markdown.tsx";
import { inlineImageLinks, type MarkdownImage } from "./markdownDocument.ts";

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

/** Keeps image taps tied to the original href across signing and Markdown escaping. */
export function InlineResolvedMarkdown({
  environmentId,
  inlineAssets,
  inlineHrefs,
  galleryIndex,
  ...props
}: MarkdownProps & {
  readonly environmentId: EnvironmentId;
  readonly inlineAssets: ReadonlyArray<InlineAssetEntry>;
  /** Inline images whose rendered destination can differ from the one written. */
  readonly inlineHrefs: ReadonlySet<string>;
  readonly galleryIndex: ReadonlyMap<string, number>;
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

  const { text, originalHref } = useMemo(
    () => inlineImageLinks(props.text, signedByHref, inlineHrefs, galleryIndex),
    [props.text, signedByHref, inlineHrefs, galleryIndex],
  );
  const { onImagePress, renderImage } = props;
  const pressOriginal = useCallback(
    (url: string) => onImagePress?.(originalHref(url)),
    [onImagePress, originalHref],
  );
  const renderOriginal = useCallback(
    (image: MarkdownImage, index: number) =>
      renderImage?.({ ...image, url: originalHref(image.url) }, index),
    [renderImage, originalHref],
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
        text={text}
        {...(onImagePress ? { onImagePress: pressOriginal } : {})}
        {...(renderImage ? { renderImage: renderOriginal } : {})}
      />
    </>
  );
}
