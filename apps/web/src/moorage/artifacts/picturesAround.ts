import type { ExpandedImagePreview } from "~/components/chat/ExpandedImagePreview";
import { freshUrl, resourceOf } from "./files";
import { isPicture, type Artifact, type ArtifactAt } from "./kinds";

/** T3 Code's viewer wants every address when it opens, so it gets the near ones of a long list. */
const EACH_SIDE = 20;

/** A picture and those beside it in its list, for a viewer that steps through them. */
export async function picturesAround(
  { environmentId, artifact }: ArtifactAt,
  list: ReadonlyArray<Artifact>,
): Promise<ExpandedImagePreview | null> {
  const all = list.filter((entry) => isPicture(entry) && entry.file !== null);
  const at = all.findIndex(({ number }) => number === artifact.number);
  const near = at < 0 ? [artifact] : all.slice(Math.max(0, at - EACH_SIDE), at + EACH_SIDE + 1);
  const found = await Promise.all(
    near.map(async (entry) => ({
      entry,
      src: await freshUrl(environmentId, resourceOf(entry)).catch(() => null),
    })),
  );
  const shown = found.flatMap(({ entry, src }) => (src === null ? [] : [{ entry, src }]));
  const index = shown.findIndex(({ entry }) => entry.number === artifact.number);
  if (index < 0) return null;
  return {
    index,
    images: shown.map(({ entry, src }) => ({
      src,
      name: entry.title,
      ...(entry.file ? { mimeType: entry.file.mimeType } : {}),
      actionsSource: {
        kind: "image",
        name: entry.file?.name ?? entry.title,
        src,
        asset: { environmentId, resource: resourceOf(entry) },
      },
    })),
  };
}
