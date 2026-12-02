import { useState } from "react";

import type { ExpandedImageItem } from "../../components/chat/ExpandedImagePreview";

/** Renews an expired ticketed image URL once on load error, keyed by the original URL so renewals stay scoped to their image. */
export function useAnychatImageRenewal<T extends Pick<ExpandedImageItem, "src" | "renewSrc">>(
  item: T | undefined,
  onFailed: (src: string | null) => void,
): { readonly item: T | undefined; readonly onError: () => void } {
  // Keyed by the original link, so a renewed link never reaches another image.
  const [renewed, setRenewed] = useState<ReadonlyMap<string, string>>(() => new Map());
  const original = item?.src ?? null;
  const renewedSrc = original === null ? undefined : renewed.get(original);
  return {
    item: item !== undefined && renewedSrc !== undefined ? { ...item, src: renewedSrc } : item,
    onError: () => {
      // An expired link is renewed once; a second failure shows as one.
      const renew = renewedSrc === undefined ? item?.renewSrc : undefined;
      if (renew === undefined || original === null) return onFailed(renewedSrc ?? original);
      void renew().then((src) =>
        src === null
          ? onFailed(original)
          : setRenewed((current) => new Map(current).set(original, src)),
      );
    },
  };
}
