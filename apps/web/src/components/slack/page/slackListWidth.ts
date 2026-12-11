export const SLACK_LIST_WIDTH_STORAGE_KEY = "t3code:slack-list-width";
export const SLACK_LIST_DEFAULT_WIDTH = 352;
export const SLACK_LIST_MIN_WIDTH = 352;
export const SLACK_LIST_MAX_WIDTH = 560;
const SLACK_READER_MIN_WIDTH = 480;

/** The list's widest size on a page this wide; the minimum wins when the page cannot fit both. */
export function slackListMaxWidth(pageWidth: number): number {
  return Math.max(
    SLACK_LIST_MIN_WIDTH,
    Math.min(SLACK_LIST_MAX_WIDTH, pageWidth - SLACK_READER_MIN_WIDTH),
  );
}
