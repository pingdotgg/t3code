interface SaveModesCapability {
  readonly version: number;
  readonly features?:
    | {
        readonly pageDuplicate?: boolean | undefined;
        readonly appendBlocks?: boolean | undefined;
        readonly tables?: boolean | undefined;
      }
    | undefined;
}

/** What a chat message can be saved as; older servers decode `blocks` on create and the append call strictly. */
export function spaceSaveToPageModes(capability: SaveModesCapability | null | undefined) {
  const supported = capability?.version === 2;
  return {
    create: supported && capability.features?.pageDuplicate === true,
    append: supported && capability.features?.appendBlocks === true,
    tables: supported && capability.features?.tables === true,
  };
}
