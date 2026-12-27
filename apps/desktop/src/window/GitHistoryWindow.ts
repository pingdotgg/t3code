export function isGitHistoryWindow(
  url: string,
  ownerUrl: string,
  frameName: string,
  historyUrl: string,
): boolean {
  return (
    url === historyUrl &&
    frameName?.startsWith("git-history-") === true &&
    URL.parse("/git-history.html", ownerUrl)?.href === historyUrl
  );
}
