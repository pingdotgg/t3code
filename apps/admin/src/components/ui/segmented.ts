/** The web app's segmented control. How an item is marked as chosen depends on its primitive. */
export const SEGMENTED_LIST = "flex w-fit shrink-0 gap-0.5 rounded-lg bg-input/40 p-0.5";
export const SEGMENTED_ITEM =
  "relative inline-flex h-6 cursor-pointer items-center justify-center rounded-md font-medium text-muted-foreground outline-none transition-colors select-none hover:bg-background/55 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset pointer-coarse:h-8 dark:hover:bg-input/32 forced-colors:data-active:bg-[Highlight] forced-colors:data-pressed:bg-[Highlight]";
/** A `Toggle` with a word on it. */
export const SEGMENTED_CHOICE = `${SEGMENTED_ITEM} px-2.5 text-xs data-pressed:bg-background data-pressed:text-foreground data-pressed:shadow-xs/10 dark:data-pressed:bg-input/72`;
