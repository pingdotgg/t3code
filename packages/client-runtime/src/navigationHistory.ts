/** Moves still under way: the page they should end on, and how many have not landed yet. */
interface PendingMoves {
  index: number;
  outstanding: number;
}
// Quick presses count from where the last one leads, not from the page still shown.
let pendingMoves: PendingMoves | null = null;

// A move to another document never settles here, and Back can restore this one from cache.
const forgetPendingMoves = () => {
  pendingMoves = null;
};

function traverseToIndex(index: number): NavigationResult | null {
  const { navigation } = window;
  const offset = index - (navigation.currentEntry?.index ?? Number.NaN);
  // Usually one step, which needs no copy of the whole entry list.
  if (offset === -1) return navigation.canGoBack ? navigation.back() : null;
  if (offset === 1) return navigation.canGoForward ? navigation.forward() : null;
  const entry = navigation.entries()[index];
  return entry ? navigation.traverseTo(entry.key) : null;
}

function trackMove(moves: PendingMoves, { committed, finished }: NavigationResult) {
  moves.outstanding += 1;
  const settle = (landed: NavigationHistoryEntry | null) => {
    moves.outstanding -= 1;
    if (pendingMoves !== moves || moves.outstanding > 0) return;
    // Going back to a page whose move is still under way joins that move, so a later one can win.
    // Any other navigation since then is newer than these presses and keeps its page.
    const correction =
      landed && landed === window.navigation.currentEntry && landed.index !== moves.index
        ? traverseToIndex(moves.index)
        : null;
    if (correction) trackMove(moves, correction);
    else pendingMoves = null;
  };
  // Both reject when another navigation replaces this one.
  committed?.then(settle, () => settle(null));
  finished?.catch(() => undefined);
}

/**
 * `window.history` also steps through the pages an embedded HTML file visited, so a link followed
 * in one would use up a step. The Navigation API only moves between the app's own pages. Returns
 * false when it knows no page that far away.
 */
export function moveThroughAppPages(delta: number): boolean {
  if (typeof window === "undefined" || !("navigation" in window)) return false;
  const from = pendingMoves?.index ?? window.navigation.currentEntry?.index ?? Number.NaN;
  const result = traverseToIndex(from + delta);
  if (!result) return false;
  pendingMoves ??= { index: from, outstanding: 0 };
  pendingMoves.index = from + delta;
  window.addEventListener("pageshow", forgetPendingMoves, { once: true });
  trackMove(pendingMoves, result);
  return true;
}
