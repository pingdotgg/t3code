import type { SpaceId, SpacePageDuplicateInput } from "@t2code/contracts/spaces";

/** Older servers decode a duplicate request strictly, so mobile hides the entry points for them. */
export const pageDuplicateAvailable = (
  capability:
    | {
        readonly version: number;
        readonly features?: { readonly pageDuplicate?: boolean | undefined };
      }
    | undefined,
) => capability?.version === 2 && capability.features?.pageDuplicate === true;

export function pageDuplicateInput(
  input: Pick<
    SpacePageDuplicateInput,
    "environmentId" | "mutationId" | "receiptEpoch" | "pageId" | "includeSubpages" | "title"
  > & { readonly destinationSpaceId?: SpaceId },
): SpacePageDuplicateInput {
  const { destinationSpaceId, ...rest } = input;
  return destinationSpaceId ? { ...rest, destination: { spaceId: destinationSpaceId } } : rest;
}
