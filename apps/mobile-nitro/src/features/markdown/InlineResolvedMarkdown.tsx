import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useImageAssetUrlState } from "../../state/assets.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { Markdown, type MarkdownProps } from "./Markdown.tsx";
import { rewriteInlineMarkdownImageUrls } from "./markdownDocument.ts";

const NO_REVISION_ATOM = Atom.make(undefined);

/** Resolves one inline/nested host image URL inside a list, blockquote, or table for T3MarkdownView. */
function InlineImageAssetResolver(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef | undefined;
  readonly href: string;
  readonly resource: AssetResource;
  readonly srcFragment: string;
  readonly onResolved: (href: string, signedUrl: string | null) => void;
}) {
  const revision = useAtomValue(
    props.threadRef !== undefined && props.resource._tag === "media-file"
      ? environmentThreadDetails.workspaceMutationIdAtom(props.threadRef)
      : NO_REVISION_ATOM,
  );
  const state = useImageAssetUrlState(props.environmentId, props.resource, revision);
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

export function InlineResolvedMarkdown({
  environmentId,
  threadRef,
  inlineAssets,
  ...props
}: MarkdownProps & {
  readonly environmentId: EnvironmentId;
  /** The thread whose workspace holds the images, so they reload when it changes. */
  readonly threadRef?: ScopedThreadRef;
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

  return (
    <>
      {inlineAssets.map((entry) => (
        <InlineImageAssetResolver
          key={entry.href}
          environmentId={environmentId}
          threadRef={threadRef}
          href={entry.href}
          resource={entry.resource}
          srcFragment={entry.srcFragment}
          onResolved={onResolved}
        />
      ))}
      <Markdown {...props} text={rewrittenText} />
    </>
  );
}
