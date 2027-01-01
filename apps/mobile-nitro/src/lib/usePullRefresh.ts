import { useEffect, useLayoutEffect, useRef, useState } from "react";

/**
 * The pull-to-refresh indicator for one `reload`, on until its promise settles. The native views
 * start their own indicator and only stop it when `refreshing` changes from true to false, so the
 * reload waits until true is on screen: one that settles at once still ends the indicator.
 */
export function usePullRefresh(reload: () => Promise<unknown>) {
  const [refreshing, setRefreshing] = useState(false);
  const latest = useRef(reload);
  useLayoutEffect(() => {
    latest.current = reload;
  });
  useEffect(() => {
    if (!refreshing) return;
    void latest
      .current()
      .catch(() => undefined)
      .then(() => setRefreshing(false));
  }, [refreshing]);
  const [onRefresh] = useState(() => () => setRefreshing(true));
  return { refreshing, onRefresh };
}
