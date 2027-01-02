import { moveThroughAppPages } from "@t3tools/client-runtime/navigation-history";

/**
 * apps/web's skipEmbeddedPages: the router's Back and Forward go through `history.go`, which also
 * steps through the pages an embedded HTML file visited. Returns the restore.
 */
export const skipEmbeddedPages = (history: History) => {
  const go = history.go.bind(history);
  history.go = (delta) => {
    if (delta === undefined || !moveThroughAppPages(delta)) go(delta);
  };
  return () => {
    Reflect.deleteProperty(history, "go");
  };
};
