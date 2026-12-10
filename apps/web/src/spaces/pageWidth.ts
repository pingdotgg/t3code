import * as Schema from "effect/Schema";
import { useLocalStorage } from "../hooks/useLocalStorage";

export const PAGE_WIDTH_STORAGE_KEY = "t2:spaces:page-width";
const MAX_PAGES = 200;
const NO_PAGES: ReadonlyArray<string> = [];
const PageIds = Schema.Array(Schema.String);

/** The full-width page ids after switching one page on or off; most recent first, bounded. */
export function withPageWidth(
  pageIds: ReadonlyArray<string>,
  pageId: string,
  fullWidth: boolean,
): ReadonlyArray<string> {
  const others = pageIds.filter((id) => id !== pageId);
  return fullWidth ? [pageId, ...others].slice(0, MAX_PAGES) : others;
}

/** Whether this viewer reads the page at full width; kept per browser, not on the server. */
export function usePageFullWidth(pageId: string) {
  const [pageIds, setPageIds] = useLocalStorage(PAGE_WIDTH_STORAGE_KEY, NO_PAGES, PageIds);
  const setFullWidth = (fullWidth: boolean) =>
    setPageIds((current) => withPageWidth(current, pageId, fullWidth));
  return [pageIds.includes(pageId), setFullWidth] as const;
}
